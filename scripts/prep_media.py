"""Before rendering: convert any video the template can't count on (QuickTime .mov, HEVC, ProRes, anything
not H.264) to an H.264 MP4, and point this run's copy of web/content.json at the converted file.
The originals in web/media/ are left alone."""
import json, os, subprocess, sys

WEB = 'web'
VIDEO = ('.mp4', '.mov', '.m4v', '.webm')

def codec(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                          'stream=codec_name,pix_fmt', '-of', 'csv=p=0', path], capture_output=True, text=True).stdout.strip()
    return out.split(',') if out else ['', '']

def needs_convert(path):
    c, pix = (codec(path) + [''])[:2]
    return not (path.lower().endswith('.mp4') and c == 'h264' and pix in ('yuv420p', 'yuvj420p'))

def convert(src):
    rel = os.path.relpath(src, WEB)                      # media/x.mov
    dst_rel = os.path.join('media', 'h264', os.path.splitext(os.path.basename(rel))[0] + '.mp4')
    dst = os.path.join(WEB, dst_rel)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if not os.path.exists(dst):
        print(f'Converting {rel} to H.264', flush=True)
        r = subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', src, '-map', '0:v:0', '-an',
                            '-vf', "scale='min(3840,iw)':-2", '-c:v', 'libx264', '-preset', 'fast', '-crf', '17',
                            '-pix_fmt', 'yuv420p', '-movflags', '+faststart', dst])
        if r.returncode:
            sys.exit(f'Could not convert {rel}')
    return dst_rel

def main():
    path = os.path.join(WEB, 'content.json')
    data = json.load(open(path))
    changed = 0
    for s in data.get('s', []):
        media = s.get('media') or []
        for j, m in enumerate(media):
            url = m.get('url') if isinstance(m, dict) else m
            if not url or not url.lower().endswith(VIDEO):
                continue
            src = os.path.join(WEB, url)
            if not os.path.exists(src) or not needs_convert(src):
                continue
            new = convert(src)
            media[j] = dict(m, url=new, v=True) if isinstance(m, dict) else {'url': new, 'v': True}
            changed += 1
    json.dump(data, open(path, 'w'), ensure_ascii=False, indent=1)
    print(f'Videos converted for this render: {changed}')

if __name__ == '__main__':
    main()
