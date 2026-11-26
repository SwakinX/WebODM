// "Split by frame": helpers for handing the frames back to the upload panel as
// separate, still-editable batches of files.
//
// Splitting itself neither creates tasks nor uploads anything: each frame becomes a
// batch that is loaded into the import panel one at a time ("just imported" state),
// where photos can still be removed and options adjusted. The tasks — and their
// boundary options — are created by the normal upload path, one batch at a time.
import { polygonToGeoJSON } from './PolygonUtils';

// Can the node crop to a boundary? Judged by the node's full option list: the form's
// `options` only lists what is currently set (often just a couple of values), not what
// the node is capable of.
export function canCrop(selectedNode){
    const names = ((selectedNode && selectedNode.options) || []).map(opt => opt.name);
    return names.indexOf("crop") !== -1 && names.indexOf("boundary") !== -1;
}

// The frame is the task's area of interest: it replaces whatever boundary / crop the
// form had, and only if the node supports them at all (same rule as the task form).
// A batch without a frame (the photos that fell outside every frame) gets no boundary.
export function taskOptions(taskInfo, latlngs){
    const options = ((taskInfo && taskInfo.options) || [])
        .filter(opt => opt.name !== "boundary" && opt.name !== "crop")
        .map(opt => ({name: opt.name, value: opt.value}));

    if (latlngs && latlngs.length >= 3 && canCrop(taskInfo && taskInfo.selectedNode)){
        options.push({name: "crop", value: "0"});
        options.push({name: "boundary", value: JSON.stringify(polygonToGeoJSON(latlngs))});
    }
    return options;
}

// Turn the frames of a split plan into upload-panel batches. A photo that is in no
// frame (strays, no-GPS files, GCP text files, photos of skipped small frames) is kept
// in an extra trailing batch so nothing silently disappears. Photos inside several
// frames stay in all of them (adjacent tasks overlap on purpose).
export function buildBatches(items, allFiles){
    const batches = items.map(item => ({name: item.name, latlngs: item.latlngs, files: item.files.slice()}));

    const framed = new Set();
    batches.forEach(batch => batch.files.forEach(file => framed.add(file)));
    const leftover = (allFiles || []).filter(file => !framed.has(file));
    if (leftover.length){
        batches.push({name: `未框入（${leftover.length} 张）`, latlngs: null, files: leftover});
    }
    return batches;
}
