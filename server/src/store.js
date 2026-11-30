import fs from 'node:fs';

// Tiny JSON-file key/value store with debounced writes.
export class JsonStore {
  constructor(file) {
    this.file = file;
    this.data = {};
    try {
      this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
    this.timer = null;
  }
  get(k) {
    return this.data[k];
  }
  set(k, v) {
    this.data[k] = v;
    this.flush();
  }
  delete(k) {
    delete this.data[k];
    this.flush();
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      fs.writeFile(this.file + '.tmp', JSON.stringify(this.data), (err) => {
        if (!err) fs.rename(this.file + '.tmp', this.file, () => {});
      });
    }, 500);
  }
}
