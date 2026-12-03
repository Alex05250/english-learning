"""Build self-hosted Edge Neural TTS US-English MP3 shards for all site vocabulary.

Usage:
  uv run --with edge-tts python scripts/build_edge_audio.py
  uv run --with edge-tts python scripts/build_edge_audio.py --limit 15
  uv run --with edge-tts python scripts/build_edge_audio.py --pack-only
"""
import argparse
import asyncio
import hashlib
import json
import os
import random
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT.parent / '_edge_audio_cache' / 'en-US-AvaNeural'
OUT_DIR = ROOT / 'assets' / 'audio'
VOICE = 'en-US-AvaNeural'
AUDIO_VERSION = '20261203b'

SPOKEN_OVERRIDES = {
    'a.m': 'A.M.',
    'esp.': 'especially',
    'etc.': 'et cetera',
    'false': 'false',
    'b.c.': 'B.C.',
    'p.m.': 'P.M.',
    'x-ray': 'X-ray',
    'ai': 'AI',
    'tv': 'TV',
    'i': 'I',
}

VALID_MP3_PREFIXES = (b'\xff\xf3', b'\xff\xf2', b'\xff\xfb', b'\xff\xfa', b'ID3')


def find_ffmpeg():
    """Locate ffmpeg executable on PATH or known Hermes local bin."""
    for candidate in (
        shutil.which('ffmpeg'),
        r'C:\Users\21458\AppData\Local\hermes\bin\ffmpeg.exe',
    ):
        if candidate and Path(candidate).is_file():
            return str(candidate)
    raise FileNotFoundError('ffmpeg executable not found')


def is_valid_mp3(data: bytes) -> bool:
    """Validate minimum size and MP3 frame sync / ID3 header."""
    return len(data) >= 1000 and any(data.startswith(prefix) for prefix in VALID_MP3_PREFIXES)


def collect_entries():
    """Extract canonical (index_key, spoken_text) entries from ALL_ITEMS pages."""
    raw_words = []
    for name in ('words-all.html', 'kaoyan-words-all.html'):
        html = (ROOT / name).read_text(encoding='utf-8')
        match = re.search(r'window\.ALL_ITEMS\s*=\s*(\[[^\n]+\]);', html)
        if not match:
            raise ValueError(f'Cannot find ALL_ITEMS in {name}')
        for item in json.loads(match.group(1)):
            word = str(item[2]).strip()
            if word and re.search(r'[A-Za-z]', word):
                raw_words.append(word)

    variants_by_lower = {}
    for word in raw_words:
        variants_by_lower.setdefault(word.lower(), set()).add(word)

    entries = {}
    for lower, variants in sorted(variants_by_lower.items()):
        if lower in SPOKEN_OVERRIDES:
            spoken = SPOKEN_OVERRIDES[lower]
        elif lower in variants:
            spoken = lower
        else:
            spoken = sorted(variants)[0]
        entries[lower] = spoken

    if 'polish' in entries:
        entries['Polish'] = 'Polish'

    return sorted(entries.items(), key=lambda kv: kv[0])


def cache_path_for(key: str, spoken: str) -> Path:
    """Deterministic safe cache filename outside the git repository."""
    safe = re.sub(r'[^a-zA-Z0-9_-]+', '_', key).strip('_') or 'word'
    digest = hashlib.sha1(f'{key}\0{spoken}'.encode('utf-8')).hexdigest()[:10]
    return CACHE_DIR / f'{safe[:40]}_{digest}.mp3'


def transcode_mp3(ffmpeg_bin: str, raw_mp3: bytes) -> bytes:
    """Transcode Edge TTS stream to compact 24kHz mono 32kbps CBR MP3 without clipping ends."""
    proc = subprocess.run(
        [
            ffmpeg_bin,
            '-hide_banner',
            '-loglevel', 'error',
            '-i', 'pipe:0',
            '-vn',
            '-ac', '1',
            '-ar', '24000',
            '-b:a', '32k',
            '-map_metadata', '-1',
            '-write_xing', '0',
            '-f', 'mp3',
            'pipe:1',
        ],
        input=raw_mp3,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode('utf-8', errors='replace').strip()
        raise RuntimeError(f'ffmpeg failed ({proc.returncode}): {err}')
    if not is_valid_mp3(proc.stdout):
        raise ValueError(f'Encoded MP3 failed validation (len={len(proc.stdout)})')
    return proc.stdout


async def synthesize_one(edge_tts_mod, ffmpeg_bin: str, key: str, spoken: str, sem: asyncio.Semaphore):
    """Synthesize and cache a single clip with retries and atomic write."""
    dest = cache_path_for(key, spoken)
    if dest.is_file():
        existing = dest.read_bytes()
        if is_valid_mp3(existing):
            return False

    async with sem:
        last_err = None
        for attempt in range(6):
            try:
                comm = edge_tts_mod.Communicate(spoken, VOICE)
                chunks = []
                async for msg in comm.stream():
                    if msg.get('type') == 'audio':
                        chunks.append(msg['data'])
                raw = b''.join(chunks)
                if len(raw) < 500:
                    raise ValueError(f'Empty Edge TTS audio for {key!r} ({spoken!r})')
                encoded = await asyncio.to_thread(transcode_mp3, ffmpeg_bin, raw)
                tmp = dest.with_suffix(f'.tmp.{os.getpid()}.{attempt}')
                tmp.write_bytes(encoded)
                os.replace(tmp, dest)
                return True
            except Exception as exc:
                last_err = exc
                delay = min(20.0, (1.5 * (2 ** attempt)) + random.uniform(0.1, 0.9))
                await asyncio.sleep(delay)
        raise RuntimeError(f'Failed to synthesize {key!r} ({spoken!r}) after 6 attempts: {last_err}')


async def generate_all(entries, concurrency: int):
    """Generate missing clips concurrently with progress reporting."""
    import edge_tts

    ffmpeg_bin = find_ffmpeg()
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    sem = asyncio.Semaphore(concurrency)

    pending = []
    cached = 0
    for key, spoken in entries:
        dest = cache_path_for(key, spoken)
        if dest.is_file() and is_valid_mp3(dest.read_bytes()):
            cached += 1
        else:
            pending.append((key, spoken))

    print(f'Entries: {len(entries)}, already cached: {cached}, to synthesize: {len(pending)}')
    if not pending:
        return

    tasks = [
        asyncio.create_task(synthesize_one(edge_tts, ffmpeg_bin, key, spoken, sem))
        for key, spoken in pending
    ]
    done = 0
    for fut in asyncio.as_completed(tasks):
        await fut
        done += 1
        if done % 200 == 0 or done == len(tasks):
            print(f'Synthesized {done}/{len(tasks)} new clips (total cached {cached + done}/{len(entries)})', flush=True)


def shard_of(key: str) -> str:
    """Return first-letter shard name ('a'..'z' or '_')."""
    return key[0].lower() if key and re.match(r'^[a-zA-Z]', key[0]) else '_'


def pack_shards(entries):
    """Pack cached MP3 clips into first-letter binary shards + index.json and verify."""
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for old_bin in OUT_DIR.glob('*.bin'):
        old_bin.unlink()

    buckets = {}
    for key, spoken in entries:
        buckets.setdefault(shard_of(key), []).append((key, spoken))

    words_index = {}
    shard_sizes = {}
    total_bytes = 0

    for shard in sorted(buckets):
        items = sorted(buckets[shard], key=lambda item: item[0])
        buf = bytearray()
        for key, spoken in items:
            clip_path = cache_path_for(key, spoken)
            if not clip_path.is_file():
                raise FileNotFoundError(f'Missing cached clip for {key!r}: {clip_path}')
            clip = clip_path.read_bytes()
            if not is_valid_mp3(clip):
                raise ValueError(f'Invalid MP3 clip in cache for {key!r}: {clip_path}')
            offset = len(buf)
            length = len(clip)
            buf.extend(clip)
            words_index[key] = [offset, length]

        shard_path = OUT_DIR / f'{shard}.bin'
        shard_path.write_bytes(bytes(buf))
        shard_sizes[shard] = len(buf)
        total_bytes += len(buf)

    index_payload = {
        'v': AUDIO_VERSION,
        'voice': VOICE,
        'format': 'audio/mpeg',
        'words': dict(sorted(words_index.items(), key=lambda kv: kv[0])),
    }
    index_path = OUT_DIR / 'index.json'
    with open(index_path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(json.dumps(index_payload, ensure_ascii=False, separators=(',', ':')) + '\n')

    # Verify every [offset, length] reads back valid MP3 bytes from its shard
    shard_cache = {s: (OUT_DIR / f'{s}.bin').read_bytes() for s in shard_sizes}
    for key, (offset, length) in index_payload['words'].items():
        data = shard_cache[shard_of(key)][offset:offset + length]
        if len(data) != length or not is_valid_mp3(data):
            raise ValueError(f'Packed verification failed for {key!r} ({offset}, {length})')

    largest_shard, largest_bytes = max(shard_sizes.items(), key=lambda kv: kv[1])
    print(
        f'Packed {len(words_index)} clips across {len(shard_sizes)} shards: '
        f'{total_bytes / 1024 / 1024:.2f} MB total, '
        f'largest shard={largest_shard}.bin ({largest_bytes / 1024 / 1024:.2f} MB), '
        f'index={index_path.stat().st_size / 1024:.1f} KB'
    )


def main():
    parser = argparse.ArgumentParser(description='Build Edge TTS MP3 shards for English Learning.')
    parser.add_argument('--limit', type=int, default=0, help='Process only first N entries (for smoke tests).')
    parser.add_argument('--concurrency', type=int, default=12, help='Max concurrent Edge TTS streams.')
    parser.add_argument('--pack-only', action='store_true', help='Skip synthesis and pack existing cache.')
    args = parser.parse_args()

    entries = collect_entries()
    if args.limit > 0:
        entries = entries[:args.limit]

    if not args.pack_only:
        asyncio.run(generate_all(entries, args.concurrency))

    pack_shards(entries)


if __name__ == '__main__':
    main()
