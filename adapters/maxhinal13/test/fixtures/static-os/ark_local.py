"""Incremental local-directory snapshots for Universal Ark.

Opt in with ARK_LOCAL_PATHS (JSON list of absolute directories).
Each source uses a deterministic, path-private hash identifier. Copies are
content-addressed, immutable, and verified. Symlinks are never followed.
"""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import uuid
from ark_providers import Provider, Source, Result

def digest(data):
    return hashlib.sha256(data).hexdigest()

def atomic_json(path, obj):
    path.parent.mkdir(parents=True,exist_ok=True)
    tmp=path.with_name(path.name+'.partial-'+uuid.uuid4().hex)
    try:
        tmp.write_text(json.dumps(obj,sort_keys=True,indent=2)+'\n',encoding='utf-8')
        os.replace(tmp,path)
    finally:
        tmp.unlink(missing_ok=True)

def configured_paths():
    raw=os.environ.get('ARK_LOCAL_PATHS')
    if not raw: return []
    value=json.loads(raw)
    if not isinstance(value,list) or any(not isinstance(x,str) for x in value):
        raise ValueError('ARK_LOCAL_PATHS must be a JSON list of paths')
    result=[]
    for item in value:
        path=Path(item).expanduser()
        if not path.is_absolute() or not path.is_dir() or path.is_symlink():
            raise ValueError('Each local source must be an existing absolute directory without a symlink root')
        result.append(path.resolve())
    return sorted(set(result))

def identifier(path):
    return 'folder/'+digest(os.path.normcase(str(path)).encode('utf-8'))[:32]

class LocalFiles(Provider):
    name='local'

    def __init__(self,paths=None):
        self.paths=paths

    def discover(self):
        paths=configured_paths() if self.paths is None else self.paths
        return [Source(self.name,identifier(p),label=p.name,
                       metadata={'path':str(p)}) for p in paths]

    def capture(self,source,archive_root):
        path=Path(source.metadata['path'])
        if not path.is_dir() or path.is_symlink():
            raise RuntimeError('Configured source disappeared or became a symlink')
        path=path.resolve()
        archive_root=Path(archive_root).resolve()
        if archive_root==path or path in archive_root.parents:
            raise RuntimeError('Archive must not be inside the source directory')
        if identifier(path)!=source.identifier:
            raise RuntimeError('Local source identity changed')
        destination=archive_root/'Local'/source.identifier.replace('/','_')
        objects=destination/'objects'/'sha256'
        snapshots=destination/'snapshots'
        entries=[]
        # os.walk is deterministic, does not follow directory symlinks and
        # checks each file again immediately before reading.
        for directory,dirs,files in os.walk(path,followlinks=False):
            dirs[:]=sorted(d for d in dirs if not (Path(directory)/d).is_symlink()
                           and (Path(directory)/d).resolve()!=archive_root)
            for filename in sorted(files):
                item=Path(directory)/filename
                if item.is_symlink() or not item.is_file():
                    continue
                if item.resolve().is_relative_to(archive_root):
                    raise RuntimeError('Refusing to archive the archive itself')
                rel=item.relative_to(path).as_posix()
                if any(part in ('.','..') for part in Path(rel).parts):
                    raise RuntimeError('Unsafe path in local directory')
                st=item.stat()
                h=hashlib.sha256()
                tmp=destination/'staging'/('object-'+uuid.uuid4().hex)
                tmp.parent.mkdir(parents=True,exist_ok=True)
                try:
                    with item.open('rb') as src,tmp.open('wb') as dst:
                        while True:
                            block=src.read(1024*1024)
                            if not block:break
                            h.update(block);dst.write(block)
                    after=item.stat()
                    if st.st_size!=after.st_size or st.st_mtime_ns!=after.st_mtime_ns:
                        raise RuntimeError('Source file changed during capture: '+rel)
                    sha=h.hexdigest()
                    target=objects/sha[:2]/sha
                    target.parent.mkdir(parents=True,exist_ok=True)
                    if target.exists():
                        existing=hashlib.sha256()
                        with target.open('rb') as archived:
                            for block in iter(lambda:archived.read(1024*1024),b''):
                                existing.update(block)
                        if existing.hexdigest()!=sha:
                            raise RuntimeError('Existing object failed SHA-256 verification')
                    else:
                        os.replace(tmp,target)
                    entries.append({'path':rel,'size':st.st_size,'sha256':sha})
                finally:
                    tmp.unlink(missing_ok=True)
        manifest={'schema':'living-ark.local.v1','source_id':source.source_id,
                  'files':entries,'captured_utc':dt.datetime.now(dt.timezone.utc).isoformat()}
        manifest_bytes=json.dumps(entries,sort_keys=True,separators=(',',':')).encode()
        snapshot_id=digest(manifest_bytes)
        manifest['snapshot_id']=snapshot_id
        target=snapshots/(snapshot_id+'.json')
        if not target.exists():atomic_json(target,manifest)
        verification=self.verify(source,archive_root,snapshot_id)
        if verification['status']!='OK':
            raise RuntimeError('Local snapshot verification failed')
        atomic_json(destination/'latest.json',{'snapshot_id':snapshot_id})
        return Result(source,'OK',{'snapshot_id':snapshot_id,
                'files':len(entries),'verified':True})

    def verify(self,source,archive_root,snapshot_id=None):
        destination=Path(archive_root)/'Local'/source.identifier.replace('/','_')
        if not snapshot_id:
            snapshot_id=json.loads((destination/'latest.json').read_text())['snapshot_id']
        manifest=json.loads((destination/'snapshots'/(snapshot_id+'.json')).read_text())
        entries=manifest['files']
        expected=digest(json.dumps(entries,sort_keys=True,separators=(',',':')).encode())
        if expected!=snapshot_id or manifest['source_id']!=source.source_id:
            return {'status':'FAILED','note':'Snapshot manifest mismatch'}
        for item in entries:
            sha=item['sha256']
            blob=destination/'objects'/'sha256'/sha[:2]/sha
            if not blob.is_file():
                return {'status':'FAILED','note':'Missing object'}
            h=hashlib.sha256()
            with blob.open('rb') as stream:
                for block in iter(lambda:stream.read(1024*1024),b''):
                    h.update(block)
            if h.hexdigest()!=sha:
                return {'status':'FAILED','note':'Object digest mismatch'}
        return {'status':'OK','files':len(entries)}

    def restore(self,source,archive_root,destination,snapshot_id=None):
        out=Path(destination).expanduser().resolve()
        if out.exists() and (not out.is_dir() or out.is_symlink() or any(out.iterdir())):
            raise RuntimeError('Restore destination must be an empty directory')
        base=Path(archive_root)/'Local'/source.identifier.replace('/','_')
        if not snapshot_id:
            snapshot_id=json.loads((base/'latest.json').read_text())['snapshot_id']
        if self.verify(source,archive_root,snapshot_id)['status']!='OK':
            raise RuntimeError('Refusing to restore invalid snapshot')
        records=json.loads((base/'snapshots'/(snapshot_id+'.json')).read_text())['files']
        for entry in records:
            rel=Path(entry['path'])
            if rel.is_absolute() or '..' in rel.parts:
                raise RuntimeError('Unsafe restore path')
            target=out/rel
            if target.resolve().is_relative_to(Path(archive_root).resolve()):
                raise RuntimeError('Restore destination overlaps the archive')
            target.parent.mkdir(parents=True,exist_ok=True)
            src=base/'objects'/'sha256'/entry['sha256'][:2]/entry['sha256']
            with src.open('rb') as reader,target.open('xb') as writer:
                shutil.copyfileobj(reader,writer)
        return {'status':'OK','files':len(records)}
