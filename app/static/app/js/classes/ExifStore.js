// EXIF GPS data of the photos selected for upload, keyed by the File object itself.
//
// MapPreview rebuilds the plotted list from this store on every redraw, so there is
// always exactly one entry per selected photo: re-reading a file cannot append a
// duplicate (it used to double every photo after each removal), and a photo that was
// removed from the upload simply drops out of the list.

export default class ExifStore {
    constructor(){
        this.cache = new Map();     // File -> entry (has GPS) | null (no GPS, or unreadable)
    }

    set(file, exif){
        if (!exif || !exif.latitude || !exif.longitude){
            this.cache.set(file, null);
            return null;
        }

        const dateTime = exif.DateTimeOriginal;
        const entry = {
            gps: {
                latitude: exif.latitude,
                longitude: exif.longitude,
                altitude: exif.GPSAltitude !== undefined ? exif.GPSAltitude : null,
            },
            timestamp: dateTime && dateTime.getTime ? dateTime.getTime() : null
        };
        this.cache.set(file, entry);
        return entry;
    }

    // Image files that have never been parsed: only these need to be read from disk
    pending(files){
        return files.filter(f => f.type.indexOf("image") === 0 && !this.cache.has(f));
    }

    // Entries for exactly `files` (the ones with GPS), in capture-time order when every
    // photo carries a timestamp.
    entries(files){
        const list = [];
        for (let i = 0; i < files.length; i++){
            const entry = this.cache.get(files[i]);
            if (entry) list.push(Object.assign({image: files[i]}, entry));
        }

        const hasTimestamp = list.length > 0 && list.every(e => e.timestamp !== null);
        if (hasTimestamp){
            list.sort((a, b) => a.timestamp - b.timestamp);
        }

        return {entries: list, hasTimestamp};
    }
}
