import * as fs from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

/** Only generated OpenClaw volume paths and descriptors this adapter opened are usable. */
export function memberVolumeFs(volume: string) {
  const root = '/home/node/.openclaw';
  const descriptors = new Set<number>();
  const path = (name: string) => {
    const rel = relative(root, resolve(name));
    if (!name.startsWith(root + '/') || rel === '..' || rel.startsWith('..' + sep)) throw Error('outside test volume');
    const target = resolve(volume, rel);
    for (let p = target; p !== volume; p = dirname(p)) {
      if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('outside test volume');
    }
    return target;
  };
  return {
    existsSync: (p: string) => fs.existsSync(path(p)),
    readFileSync: (p: string, enc: BufferEncoding) => fs.readFileSync(path(p), enc),
    openSync(p: string, flags: string, mode: number) {
      const fd = fs.openSync(path(p), flags, mode);
      descriptors.add(fd);
      return fd;
    },
    writeFileSync(fd: number, data: string) {
      if (!descriptors.has(fd)) throw Error('outside test volume');
      fs.writeFileSync(fd, data);
    },
    closeSync(fd: number) {
      if (!descriptors.delete(fd)) throw Error('outside test volume');
      fs.closeSync(fd);
    },
    renameSync: (from: string, to: string) => fs.renameSync(path(from), path(to)),
    unlinkSync: (p: string) => fs.unlinkSync(path(p)),
  };
}
