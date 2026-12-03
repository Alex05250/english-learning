"""Build the site's subset of the pinned English-to-IPA CMU dictionary.

Usage: python scripts/build_pronunciations.py /path/to/dict.json
Download data/dict.json from the fixed version documented in scripts/README.md.
The unrelated homophone data in the upstream file is not used.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def main():
    source = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))['w']
    words = set()
    for name in ('words-all.html', 'kaoyan-words-all.html'):
        html = (ROOT / name).read_text(encoding='utf-8')
        match = re.search(r'window\.ALL_ITEMS\s*=\s*(\[[^\n]+\]);', html)
        if not match:
            raise ValueError(f'Cannot find ALL_ITEMS in {name}')
        words.update(item[2].lower() for item in json.loads(match.group(1)))
    selected = {word: source[word] for word in sorted(words) if word in source}
    output = ROOT / 'assets' / 'pronunciations.json'
    output.write_text(json.dumps(selected, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')
    print(f'{len(selected)} of {len(words)} distinct words matched')


if __name__ == '__main__':
    main()
