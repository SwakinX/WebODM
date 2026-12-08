# -*- coding: utf-8 -*-
from django.conf import settings
from django.core.management.base import BaseCommand, CommandError

from app.cgcs2000_export import export_package


class Command(BaseCommand):
    help = ("Export task GeoTIFF assets (orthophoto/dsm/dtm) to CGCS2000 "
            "Gauss-Kruger, keeping the project/task name hierarchy. "
            "easting=cm (default) has no zone prefix; easting=zone prefixes it.")

    def add_arguments(self, parser):
        parser.add_argument("--out", default="",
                            help="Output root (overrides CGCS2000_EXPORT_DIR)")
        parser.add_argument("--media", default="",
                            help="MEDIA_ROOT to scan (default: settings.MEDIA_ROOT)")
        parser.add_argument("--band", type=int, default=0, choices=(3, 6),
                            help="3- or 6-degree zone (default: settings value, 3)")
        parser.add_argument("--zone", default="",
                            help="'auto' or a fixed zone number")
        parser.add_argument("--easting", default="", choices=("cm", "zone"),
                            help="cm = 不带带号（默认，EPSG 4534..4554）；"
                                 "zone = 带号前缀（EPSG 4513..4533）")
        parser.add_argument("--resample", default="",
                            help="gdalwarp resampling method (default: bilinear)")
        parser.add_argument("--force", action="store_true", default=False,
                            help="Rebuild outputs even when they are up to date")
        parser.add_argument("--project", default="", help="Only this project id")
        parser.add_argument("--task", default="", help="Only this task id")

    def handle(self, *args, **options):
        out_root = options["out"] or getattr(settings, "CGCS2000_EXPORT_DIR", "")
        if not out_root:
            raise CommandError("No output directory: pass --out or set CGCS2000_EXPORT_DIR")
        media_root = options["media"] or getattr(settings, "MEDIA_ROOT", "")
        if not media_root:
            raise CommandError("MEDIA_ROOT is not configured")

        band = options["band"] or int(getattr(settings, "CGCS2000_EXPORT_BAND", 3))
        zone = options["zone"] or getattr(settings, "CGCS2000_EXPORT_ZONE", "auto")
        easting = options["easting"] or getattr(settings, "CGCS2000_EXPORT_EASTING", "cm")
        resample = options["resample"] or getattr(settings, "CGCS2000_EXPORT_RESAMPLE", "bilinear")
        force = options["force"] or bool(getattr(settings, "CGCS2000_EXPORT_FORCE", False))
        gdalwarp = getattr(settings, "CGCS2000_GDALWARP", "")

        from app.models import Task

        def lookup(project_id, task_id):
            """Names as shown in the UI; falls back to id-based names offline."""
            try:
                task = Task.objects.select_related("project").get(
                    pk=task_id, project_id=project_id)
                return (task.project.name, task.name or str(task.id))
            except Exception:
                return None

        report = export_package(
            media_root, out_root, name_lookup=lookup, band=band, zone=zone,
            resample=resample, force=force, gdalwarp=gdalwarp or None,
            project_filter=options["project"] or None,
            task_filter=options["task"] or None, easting=easting)

        if report.get("error"):
            raise CommandError(report["error"])
        self.stdout.write(self.style.SUCCESS(
            "CGCS2000 export done -> %s | band=%s easting=%s | %s" %
            (out_root, band, easting, report.get("summary", {}))))
