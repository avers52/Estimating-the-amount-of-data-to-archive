"""Integration checks against a running backend with PostgreSQL + Redis.
Run: python scripts/check_indexes_feed.py [--base http://localhost:3000] [--login USER]
Uses only the Python standard library. The test visits 200 feed cards in a fresh session.
"""
import argparse
import getpass
import http.cookiejar
import json
from urllib.parse import urlencode
from urllib.request import build_opener, HTTPCookieProcessor, Request
from urllib.error import HTTPError


def client():
    jar = http.cookiejar.CookieJar()
    return build_opener(HTTPCookieProcessor(jar)), jar


def call(opener, base, path, query=None, body=None):
    url = base.rstrip('/') + path + ('?' + urlencode(query) if query else '')
    data = json.dumps(body).encode() if body is not None else None
    req = Request(url, data=data, headers={'Content-Type': 'application/json'} if data else {})
    with opener.open(req, timeout=30) as resp:
        return json.load(resp)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', default='http://localhost:3000')
    parser.add_argument('--login', help='Optional existing test account; password is prompted securely.')
    args = parser.parse_args()
    base = args.base
    path = '/api/compression-algorithms'
    guest, jar = client()
    p1 = call(guest, base, path, {'min_compression_ratio': 1, 'page': 1, 'limit': 12})
    assert p1['total'] >= 150000, p1['total']
    assert len(p1['items']) == 12
    assert any(c.name == 'connect.sid' for c in jar), 'Guest cookie missing'
    p2 = call(guest, base, path, {'min_compression_ratio': 1, 'page': 2, 'limit': 12})
    assert not ({x['algorithm_id'] for x in p1['items']} & {x['algorithm_id'] for x in p2['items']})
    filtered = call(guest, base, path, {'min_compression_ratio': 5, 'page': 1, 'limit': 12})
    assert filtered['total'] >= 150
    assert all(float(x['compression_ratio']) >= 5 for x in filtered['items'])
    try:
        call(guest, base, path, {'limit': 101})
        raise AssertionError('limit=101 must fail')
    except HTTPError as exc:
        assert exc.code == 400, exc.code
    print('PASS: database size, guest cookie, pagination, filter, server-side maximum limit')

    entry = call(guest, base, path + '/feed')
    ids = set()
    for pos in range(1, 201):
        assert entry['feed_position'] == pos, entry
        assert entry['feed_batch_position'] == (pos - 1) % 100 + 1, entry
        assert entry['feed_batch_size'] == 100
        assert entry['algorithm_id'] not in ids, 'Repeated algorithm in first 200 cards'
        ids.add(entry['algorithm_id'])
        if pos < 200:
            entry = call(guest, base, path + '/feed', {'next': 'true', 'algorithm_id': entry['algorithm_id']})
    assert call(guest, base, path + '/feed')['algorithm_id'] == entry['algorithm_id'], 'Cursor not restored'
    other, _ = client()
    call(other, base, path)
    assert call(other, base, path + '/feed')['feed_position'] == 1
    print('PASS: 200 unique cards, transition at 100 -> 101, reload, separate guest sessions')
    if args.login:
        call(guest, base, '/api/login', body={'login': args.login, 'password': getpass.getpass('Password: ')})
        call(guest, base, path)
        assert call(guest, base, path + '/feed')['feed_position'] == 1
        print('PASS: separate authenticated feed')
    print('Inspect Redis with docker exec archive_redis redis-cli --scan --pattern "archive:feed:*:cards"')


if __name__ == '__main__':
    main()
