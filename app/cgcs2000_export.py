# -*- coding: utf-8 -*-
"""
CGCS2000 (Gauss-Kruger) exporter for WebODM task assets.

Design notes:
 - No Django imports at module level: this file can be tested with a plain
   Python interpreter (the portable package's python39 ships rasterio/GDAL).
 - Only GeoTIFF assets are reprojected: orthophoto.tif, dsm.tif, dtm.tif.
   Missing assets are skipped silently (a task may not produce all of them).
 - Output keeps the UI naming hierarchy: <out>/<project name>/<task name>/<file>.
 - Two GK easting conventions are supported via `easting`:
     * "cm"   (default since 2026-12-08): CM variants, EPSG 4534..4554 for
       3-degree / 4502..4512 for 6-degree. False easting = 500,000 with **no
       zone prefix** — this is what the client asked for ("不带带号").
     * "zone": zone-prefixed variants, EPSG 4513..4533 / 4491..4501, false
       easting = Z * 1,000,000 + 500,000.
"""

from __future__ import print_function

import json
import math
import os
import shutil
import subprocess
import threading
import traceback

# Canonical output name -> candidate source paths inside a task's assets/ dir.
# Layout 1: standalone/imported assets (orthophoto.tif directly under assets/)
# Layout 2: native ODM output, i.e. Task.ASSETS_MAP paths in subfolders
TIF_ASSETS = (
    ("orthophoto.tif", ("orthophoto.tif", "odm_orthophoto/odm_orthophoto.tif")),
    ("dsm.tif",        ("dsm.tif",        "odm_dem/dsm.tif")),
    ("dtm.tif",        ("dtm.tif",        "odm_dem/dtm.tif")),
)
INVALID_CHARS = '\\/:*?"<>|'


def ensure_proj_env():
    """Neutralise machine-level PROJ/GDAL variables that point at older data.

    A machine with PostGIS/QGIS installed often exports PROJ_LIB / GDAL_DATA
    system-wide; those proj.db files can be older than the GDAL bundled with
    the portable package and make CRS lookups fail with OGR error 6.
    When running inside the portable package, prefer its own rasterio data.
    """
    here = os.path.dirname(os.path.abspath(__file__))          # <pkg>/webodm/app
    pkg = os.path.dirname(os.path.dirname(here))                # <pkg>
    current = os.environ.get("PROJ_LIB", "")
    if current and os.path.normcase(os.path.abspath(current)).startswith(
            os.path.normcase(os.path.abspath(pkg))):
        return                                                  # start.ps1 already set it
    bundled = os.path.join(pkg, "python39", "Lib", "site-packages",
                           "rasterio", "proj_data")
    if os.path.isfile(os.path.join(bundled, "proj.db")):
        os.environ["PROJ_LIB"] = bundled
        os.environ["PROJ_DATA"] = bundled
        gdal_data = os.path.join(pkg, "tools", "osgeo", "data", "gdal")
        if os.path.isdir(gdal_data):
            os.environ["GDAL_DATA"] = gdal_data


def gdalwarp_env(tool):
    """Environment for the GDAL CLI: use the PROJ data shipped beside it."""
    env = os.environ.copy()
    base = os.path.dirname(os.path.abspath(tool))
    proj_dir = os.path.join(base, "data", "proj")
    gdal_dir = os.path.join(base, "data", "gdal")
    if os.path.isfile(os.path.join(proj_dir, "proj.db")):
        env["PROJ_LIB"] = proj_dir
        env["PROJ_DATA"] = proj_dir
    if os.path.isdir(gdal_dir):
        env["GDAL_DATA"] = gdal_dir
    return env


def safe_name(value, fallback):
    """Windows-safe directory name that matches the label shown in the UI."""
    if value is None:
        value = ""
    name = str(value).strip()
    if not name:
        return fallback
    cleaned = "".join("_" if (ch in INVALID_CHARS or ord(ch) < 32) else ch
                      for ch in name)
    out = cleaned.strip().rstrip(".")
    while "__" in out:
        out = out.replace("__", "_")
    if len(out) > 120:
        out = out[:120].rstrip()
    return out or fallback


def compute_zone(longitude, band=3):
    """CGCS2000 GK zone number for a longitude in decimal degrees."""
    lon = float(longitude)
    if band == 6:
        return int(math.floor(lon / 6.0) + 1)                  # 13..23
    return int(math.floor(lon / 3.0 + 0.5))                    # 25..45


EASTING_MODES = ("cm", "zone")
AUTO_EPSG_PREFIX = "cgcs2000-3deg-"


def normalize_easting(value):
    """Accept None / 'CM' / 'zone' / '带号' variants; default to cm (no zone prefix)."""
    text = str(value or "").strip().lower()
    if text in ("zone", "带号", "with-zone", "zoned", "prefix"):
        return "zone"
    return "cm"


def epsg_for_zone(zone, band=3, easting="cm"):
    """EPSG code for a GK zone.

    easting="cm"  -> CM variants, no zone prefix (default)
    easting="zone" -> zone-prefixed variants
    """
    easting = normalize_easting(easting)
    if band == 6:
        if not (13 <= zone <= 23):
            raise ValueError("6-degree zone must be 13..23 (got %s)" % zone)
        return zone + (4478 if easting == "zone" else 4489)   # 4491..4501 / 4502..4512
    if not (25 <= zone <= 45):
        raise ValueError("3-degree zone must be 25..45 (got %s)" % zone)
    return zone + (4488 if easting == "zone" else 4509)       # 4513..4533 / 4534..4554


def find_gdalwarp(explicit=None):
    candidates = []
    if explicit:
        candidates.append(explicit)
    found = shutil.which("gdalwarp")
    if found:
        candidates.append(found)
    here = os.path.dirname(os.path.abspath(__file__))
    pkg = os.path.dirname(os.path.dirname(here))
    candidates.append(os.path.join(pkg, "tools", "osgeo", "gdalwarp.exe"))
    candidates.append(os.path.join(pkg, "tools", "osgeo", "gdalwarp"))
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    raise RuntimeError("gdalwarp not found; set CGCS2000_GDALWARP in settings")


def find_gdaladdo(gdalwarp_path=None):
    """gdaladdo 与 gdalwarp 同目录。找不到返回 None——金字塔是可选步骤，不该让导出失败。"""
    tool = find_gdalwarp(gdalwarp_path)
    if not tool:
        return None
    base = os.path.dirname(os.path.abspath(tool))
    for name in ("gdaladdo.exe", "gdaladdo"):
        candidate = os.path.join(base, name)
        if os.path.isfile(candidate):
            return candidate
    return None


def build_overviews(path, gdalwarp=None, levels=(2, 4, 8, 16, 32)):
    """为正射影像（DOM）建内部金字塔。

    大图在 QGIS/ArcGIS 里缩放时，没有金字塔会逐像素重采样，几 GB 的 DOM 卡到不能用。
    这里用 average 算法建 2/4/8/16/32 五级，压缩方式 DEFLATE 与主图一致。
    只对 orthophoto 调用；DSM/DTM 是等值面数据，不需要。
    """
    tool = find_gdaladdo(gdalwarp)
    if not tool:
        return {"status": "skipped", "reason": "gdaladdo not found"}
    cmd = [tool, "-r", "average",
           "--config", "COMPRESS_OVERVIEW", "DEFLATE",
           "--config", "GDAL_TIFF_OVR_BLOCKSIZE", "256",
           path] + [str(x) for x in levels]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, universal_newlines=True,
                              errors="replace", timeout=7200,
                              env=gdalwarp_env(tool))
    except Exception as exc:
        return {"status": "failed", "error": str(exc)}
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "gdaladdo failed").strip()
        return {"status": "failed", "error": detail[-500:]}
    return {"status": "built", "levels": list(levels)}


def raster_info(path):
    """Read CRS, centre longitude and nodata. No Django dependency."""
    ensure_proj_env()
    import rasterio
    from rasterio.warp import transform_bounds

    with rasterio.open(path) as src:
        crs = src.crs
        bounds = src.bounds
        nodata = src.nodata
        if crs is None:
            return {"crs": None, "epsg": None, "centre_lon": None,
                    "nodata": nodata}
        try:
            epsg = crs.to_epsg()
        except Exception:
            epsg = None
        try:
            wgs = transform_bounds(crs, "EPSG:4326", *bounds)
            centre_lon = (wgs[0] + wgs[2]) / 2.0
        except Exception as exc:
            raise RuntimeError("cannot transform extent to EPSG:4326: %s" % exc)
        return {"crs": crs.to_wkt(), "epsg": epsg,
                "centre_lon": centre_lon, "nodata": nodata}


def auto_epsg_for_raster(path, easting="cm", band=3):
    """Resolve the CGCS2000 GK EPSG for a raster from its centre longitude.

    Used by the interactive export dialog, where the user picks
    "CGCS2000 3-degree (auto)" instead of a fixed EPSG code.
    """
    info = raster_info(path)
    if info.get("centre_lon") is None:
        raise ValueError("cannot determine raster centre longitude")
    zone = compute_zone(info["centre_lon"], band)
    return epsg_for_zone(zone, band, easting), zone, info["centre_lon"]


def convert_tif(src_path, dst_path, band=3, zone="auto", resample="bilinear",
                force=False, gdalwarp=None, easting="cm"):
    """Reproject one GeoTIFF. Returns a status dict; never raises on bad data."""
    if not os.path.isfile(src_path):
        return {"status": "missing", "src": src_path}
    if os.path.isfile(dst_path) and not force:
        try:
            if os.path.getmtime(dst_path) >= os.path.getmtime(src_path):
                return {"status": "uptodate", "dst": dst_path}
        except OSError:
            pass

    try:
        info = raster_info(src_path)
    except Exception as exc:
        return {"status": "failed", "src": src_path, "error": str(exc)}
    if not info["crs"]:
        return {"status": "no_crs", "src": src_path}

    try:
        z = compute_zone(info["centre_lon"], band) if zone == "auto" else int(zone)
        dst_epsg = epsg_for_zone(z, band, easting)
        tool = find_gdalwarp(gdalwarp)
    except Exception as exc:
        return {"status": "failed", "src": src_path, "error": str(exc)}

    ensure_proj_env()
    os.makedirs(os.path.dirname(os.path.abspath(dst_path)), exist_ok=True)
    tmp = dst_path + ".tmp.tif"
    if os.path.exists(tmp):
        try:
            os.remove(tmp)
        except OSError:
            pass
    # 覆盖重导时旧金字塔/辅助文件必须一起清掉，否则 GDAL 可能优先读旧的 .ovr
    for sidecar in (".ovr", ".aux.xml", ".tmp.tif.aux.xml"):
        stale = dst_path + sidecar
        if os.path.exists(stale):
            try:
                os.remove(stale)
            except OSError:
                pass

    cmd = [tool, "-t_srs", "EPSG:%d" % dst_epsg, "-r", resample,
           "-co", "COMPRESS=DEFLATE", "-co", "TILED=YES",
           "-co", "BIGTIFF=IF_SAFER", "-overwrite"]
    if info["epsg"]:
        cmd += ["-s_srs", "EPSG:%d" % info["epsg"]]
    else:
        cmd += ["-s_srs", info["crs"]]
    if info["nodata"] is not None:
        cmd += ["-srcnodata", str(info["nodata"]),
                "-dstnodata", str(info["nodata"])]
    cmd += [src_path, tmp]

    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, universal_newlines=True,
                              errors="replace", timeout=3600,
                              env=gdalwarp_env(tool))
    except Exception as exc:
        return {"status": "failed", "src": src_path, "error": str(exc)}
    if proc.returncode != 0 or not os.path.isfile(tmp):
        detail = (proc.stderr or proc.stdout or "gdalwarp failed").strip()
        return {"status": "failed", "src": src_path,
                "error": detail[-800:]}
    os.replace(tmp, dst_path)
    return {"status": "converted", "src": src_path, "dst": dst_path,
            "src_epsg": info["epsg"], "dst_epsg": dst_epsg,
            "zone": z, "band": band, "easting": normalize_easting(easting),
            "centre_lon": round(info["centre_lon"], 6)}


def export_asset_dir(asset_dir, project_name, task_name, out_root,
                     band=3, zone="auto", resample="bilinear", force=False,
                     gdalwarp=None, easting="cm"):
    """Export all available TIF assets of one task, keeping the UI name hierarchy."""
    project_dir = safe_name(project_name, "project")
    task_dir = safe_name(task_name, "task")
    dest_dir = os.path.join(out_root, project_dir, task_dir)
    os.makedirs(dest_dir, exist_ok=True)

    results = []
    for filename, candidates in TIF_ASSETS:
        src = None
        for candidate in candidates:
            path = os.path.join(asset_dir, *candidate.split("/"))
            if os.path.isfile(path):
                src = path
                break
        if src is None:
            results.append({"file": filename, "status": "missing"})
            continue
        result = convert_tif(src, os.path.join(dest_dir, filename), band=band,
                             zone=zone, resample=resample, force=force,
                             gdalwarp=gdalwarp, easting=easting)
        result["file"] = filename
        result["source"] = src
        # 只有 DOM 需要金字塔：等值面（DSM/DTM）按块读取，建了纯属浪费空间
        if filename == "orthophoto.tif" and result.get("status") == "converted":
            dst = os.path.join(dest_dir, filename)
            if os.path.isfile(dst):
                result["pyramid"] = build_overviews(dst, gdalwarp=gdalwarp)
        results.append(result)

    metadata = {
        "project_name": project_name,
        "task_name": task_name,
        "output_dir": dest_dir,
        "source_asset_dir": asset_dir,
        "band_degrees": band,
        "zone_mode": zone,
        "easting_mode": normalize_easting(easting),
        "assets": results,
    }
    try:
        with open(os.path.join(dest_dir, "metadata.json"), "w",
                  encoding="utf-8") as handle:
            json.dump(metadata, handle, ensure_ascii=False, indent=2)
    except Exception:
        pass
    return {"project": project_dir, "task": task_dir,
            "dir": dest_dir, "assets": results}


def export_package(media_root, out_root, name_lookup=None, band=3, zone="auto",
                   resample="bilinear", force=False, gdalwarp=None,
                   project_filter=None, task_filter=None, easting="cm"):
    """Scan <media_root>/project/*/task/*/assets and export every TIF asset."""
    projects_root = os.path.join(media_root, "project")
    if not os.path.isdir(projects_root):
        return {"tasks": [], "error": "media project dir not found: %s" % projects_root}
    os.makedirs(out_root, exist_ok=True)

    tasks_report = []
    used_names = {}
    for pid in sorted(os.listdir(projects_root)):
        task_root = os.path.join(projects_root, pid, "task")
        if not os.path.isdir(task_root):
            continue
        if project_filter and str(pid) != str(project_filter):
            continue
        for tid in sorted(os.listdir(task_root)):
            if task_filter and str(tid) != str(task_filter):
                continue
            asset_dir = os.path.join(task_root, tid, "assets")
            if not os.path.isdir(asset_dir):
                continue
            pname, tname = "project_%s" % pid, "task_%s" % tid
            if name_lookup:
                try:
                    looked = name_lookup(pid, tid)
                    if looked:
                        pname, tname = looked
                except Exception:
                    pass
            # De-duplicate while keeping the UI label wherever possible
            safe_p = safe_name(pname, "project_%s" % pid)
            owner = used_names.setdefault(("p", safe_p), str(pid))
            if owner != str(pid):
                safe_p = "%s_%s" % (safe_p, str(pid)[:8])
            safe_t = safe_name(tname, "task_%s" % tid)
            key = (safe_p, safe_t)
            if key in used_names:
                safe_t = "%s_%s" % (safe_t, str(tid)[:8])
            used_names[key] = True
            tasks_report.append(export_asset_dir(
                asset_dir, safe_p, safe_t, out_root, band=band, zone=zone,
                resample=resample, force=force, gdalwarp=gdalwarp,
                easting=easting))

    counts = {}
    for task in tasks_report:
        for item in task["assets"]:
            counts[item["status"]] = counts.get(item["status"], 0) + 1
    report = {"out_root": out_root, "band_degrees": band,
              "zone_mode": zone, "easting_mode": normalize_easting(easting),
              "summary": counts, "tasks": tasks_report}
    try:
        with open(os.path.join(out_root, "export_report.json"), "w",
                  encoding="utf-8") as handle:
            json.dump(report, handle, ensure_ascii=False, indent=2)
    except Exception:
        pass
    return report


def schedule_export_for_task(task):
    """Called when a task completes. Non-blocking; never affects task status."""
    try:
        from django.conf import settings
    except Exception:
        return False
    if not getattr(settings, "CGCS2000_EXPORT_ENABLED", True):
        return False
    out_root = getattr(settings, "CGCS2000_EXPORT_DIR", "")
    if not out_root:
        return False
    try:
        project_name = task.project.name
        task_name = task.name or str(task.id)
        asset_dir = task.assets_path("")
    except Exception:
        return False

    band = int(getattr(settings, "CGCS2000_EXPORT_BAND", 3))
    zone = getattr(settings, "CGCS2000_EXPORT_ZONE", "auto")
    resample = getattr(settings, "CGCS2000_EXPORT_RESAMPLE", "bilinear")
    force = bool(getattr(settings, "CGCS2000_EXPORT_FORCE", False))
    easting = getattr(settings, "CGCS2000_EXPORT_EASTING", "cm")
    gdalwarp = getattr(settings, "CGCS2000_GDALWARP", "")

    def _run():
        try:
            export_asset_dir(asset_dir, project_name, task_name, out_root,
                             band=band, zone=zone, resample=resample,
                             force=force, gdalwarp=gdalwarp or None,
                             easting=easting)
        except Exception as exc:
            print("CGCS2000 export failed for task %s: %s" % (task.id, exc))
            traceback.print_exc()

    worker = threading.Thread(target=_run,
                              name="cgcs2000-export-%s" % str(task.id)[:8])
    worker.daemon = True
    worker.start()
    return True
