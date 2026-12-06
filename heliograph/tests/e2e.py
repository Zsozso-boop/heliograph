"""Headless end-to-end test of the Heliograph UI with mocked network services.
Run:  python3 tests/e2e.py   (serves the repo on localhost:8765)
"""
import io, json, math, re, sys, threading, time, os, functools
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import urlparse, parse_qs, unquote_plus
from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'tests', 'out'); os.makedirs(OUT, exist_ok=True)
MOCK = open(os.path.join(ROOT, 'tests', 'cesium-mock.js')).read()

class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = ThreadingHTTPServer(('127.0.0.1', 8765), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=srv.serve_forever, daemon=True).start()

PEAK = (7.6586, 45.9763)  # Matterhorn summit (lon, lat), 4478 m

def terrarium_png(z, x, y):
    img = Image.new('RGB', (256, 256))
    px = img.load()
    n = 2 ** z * 256
    for j in range(256):
        lat = math.degrees(math.atan(math.sinh(math.pi - 2 * math.pi * (y * 256 + j + .5) / n)))
        for i in range(256):
            lon = (x * 256 + i + .5) / n * 360 - 180
            dx = (lon - PEAK[0]) * 111320 * math.cos(math.radians(46)); dy = (lat - PEAK[1]) * 110574
            d = math.hypot(dx, dy)
            h = 1600 + max(0, 2878 - d * 0.55)  # cone: 4478 m peak, ~5 km base radius
            v = h + 32768
            r = int(v // 256); g = int(v % 256); b = int((v - int(v)) * 256)
            px[i, j] = (r, g, b)
    buf = io.BytesIO(); img.save(buf, 'PNG'); return buf.getvalue()

def meteo(url):
    q = parse_qs(urlparse(url).query)
    tzname = 'Europe/Zurich'
    if 'hourly' not in q:
        return {'timezone': tzname, 'latitude': float(q['latitude'][0]), 'longitude': float(q['longitude'][0])}
    s = datetime.fromisoformat(q['start_date'][0]).replace(tzinfo=timezone(timedelta(hours=1)))
    e = datetime.fromisoformat(q['end_date'][0]).replace(tzinfo=timezone(timedelta(hours=1))) + timedelta(days=1)
    n = int((e - s).total_seconds() // 3600)
    times = [int((s + timedelta(hours=k)).timestamp()) for k in range(n)]
    vars_ = q['hourly'][0].split(',')
    hourly = {'time': times}
    for v in vars_:
        arr = []
        for k in range(n):
            h = k % 24
            if v.startswith('cloud_cover'): arr.append(15 + 70 * (1 if 13 <= h <= 17 else 0) * (0.5 if v.endswith('high') else 1))
            elif v == 'temperature_2m': arr.append(-2 + 8 * math.sin((h - 8) / 24 * 2 * math.pi))
            elif v in ('precipitation', 'rain'): arr.append(1.8 if 15 <= h <= 16 else 0)
            elif v == 'precipitation_probability': arr.append(70 if 14 <= h <= 17 else 5)
            elif v == 'direct_normal_irradiance': arr.append(650 if 9 <= h <= 13 else 40)
            elif v == 'weather_code': arr.append(61 if 15 <= h <= 16 else 2)
            elif v == 'visibility': arr.append(24000)
            elif v == 'surface_pressure': arr.append(850)
            elif v == 'wind_direction_10m': arr.append(250)
            else: arr.append(12)
        hourly[v] = arr
    return {'timezone': tzname, 'latitude': 45.98, 'longitude': 7.66, 'elevation': 1650, 'hourly': hourly}

def overpass():
    lon0, lat0 = 7.7491, 46.0207
    ky = 6371008.8 * math.pi / 180; kx = ky * math.cos(math.radians(lat0))
    def sq(cx, cy, s):
        return [{'lon': lon0 + x / kx, 'lat': lat0 + y / ky} for x, y in [(cx-s,cy-s),(cx+s,cy-s),(cx+s,cy+s),(cx-s,cy+s),(cx-s,cy-s)]]
    return {'elements': [
        {'type': 'way', 'id': 1, 'tags': {'building': 'hotel', 'name': 'Hotel Test', 'height': '24'}, 'geometry': sq(0, -40, 12)},
        {'type': 'way', 'id': 2, 'tags': {'building': 'house'}, 'geometry': sq(60, 20, 8)},
        {'type': 'way', 'id': 3, 'tags': {'building': 'yes', 'building:levels': '5'}, 'geometry': sq(-50, 30, 10)},
    ]}

PHOTON = {'features': [
    {'geometry': {'coordinates': [7.6586, 45.9763]}, 'properties': {'name': 'Matterhorn', 'osm_key': 'natural', 'osm_value': 'peak', 'country': 'Switzerland', 'state': 'Valais', 'ele': '4478'}},
    {'geometry': {'coordinates': [7.7491, 46.0207]}, 'properties': {'name': 'Zermatt', 'osm_key': 'place', 'osm_value': 'village', 'country': 'Switzerland'}},
]}

def route(r):
    url = r.request.url
    try:
        if re.search(r'Cesium\.js$', url): return r.fulfill(status=200, content_type='application/javascript', body=MOCK)
        if url.endswith('widgets.css'): return r.fulfill(status=200, content_type='text/css', body='')
        m = re.search(r'terrarium/(\d+)/(\d+)/(\d+)\.png', url)
        if m: return r.fulfill(status=200, content_type='image/png', body=terrarium_png(*map(int, m.groups())))
        if 'open-meteo.com' in url: return r.fulfill(status=200, content_type='application/json', body=json.dumps(meteo(url)), headers={'Access-Control-Allow-Origin': '*'})
        if 'interpreter' in url: return r.fulfill(status=200, content_type='application/json', body=json.dumps(overpass()), headers={'Access-Control-Allow-Origin': '*'})
        if 'photon.komoot.io/reverse' in url: return r.fulfill(status=200, content_type='application/json', body=json.dumps({'features': [{'properties': {'name': 'Bahnhofstrasse', 'city': 'Zermatt', 'country': 'Switzerland'}}]}), headers={'Access-Control-Allow-Origin': '*'})
        if 'photon.komoot.io' in url: return r.fulfill(status=200, content_type='application/json', body=json.dumps(PHOTON), headers={'Access-Control-Allow-Origin': '*'})
        if 'nominatim' in url: return r.fulfill(status=200, content_type='application/json', body='[]', headers={'Access-Control-Allow-Origin': '*'})
        if url.startswith('http://127.0.0.1:8765'): return r.continue_()
        return r.fulfill(status=204, body='')
    except Exception as e:
        print('route error', url, e); return r.abort()

results = []
def check(cond, msg):
    results.append((bool(cond), msg)); print(('  ✓ ' if cond else '  ✗ ') + msg)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--use-gl=swiftshader', '--enable-unsafe-swiftshader'])
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, timezone_id='Europe/Budapest', locale='en-GB')
    ctx.route('**/*', route)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
    page.goto('http://127.0.0.1:8765/index.html')
    page.wait_for_selector('#boot.done', timeout=15000)
    check(page.is_visible('#welcome'), 'welcome card shown on first run')
    page.screenshot(path=f'{OUT}/01-welcome.png')

    page.click('[data-welcome="matterhorn"]')
    page.wait_for_function("document.querySelector('#panel-light').textContent.includes('Sunlit windows')", timeout=20000)
    # fixed date/time for determinism
    page.evaluate("""() => { location.hash=''; }""")
    page.click('#btnDate'); page.wait_for_selector('.cal-grid button')
    page.fill('#calYear', '2026'); page.dispatch_event('#calYear', 'change')
    page.click('[data-preset="dec"]'); page.fill('#calTime', '09:30'); page.click('#calApply')
    page.wait_for_timeout(1200)
    check('21 Dec 2026' in page.inner_text('#dateLabel') or 'Dec 2026' in page.inner_text('#dateLabel'), f"calendar preset sets December solstice ({page.inner_text('#dateLabel')})")
    check(page.inner_text('#timeLabel') == '09:30', 'time set from calendar')
    check('CET' in page.inner_text('#tzLabel') or 'GMT+1' in page.inner_text('#tzLabel') or '+01:00' in page.inner_text('#tzLabel'), f"location time zone applied ({page.inner_text('#tzLabel')})")
    page.click('#summary'); page.wait_for_timeout(500)
    light = page.text_content('#panel-light')
    check('Direct sun on this day' in light and 'Horizon' in light, 'light panel renders day analysis + horizon chart')
    check('3 within' in light, 'Overpass buildings loaded into analysis')
    check(page.locator('#panel-light svg').count() >= 1, 'horizon chart SVG present')
    page.screenshot(path=f'{OUT}/02-light.png')
    # Zermatt in December: the Matterhorn-like cone lies SW → morning sun blocked by terrain?
    st = page.evaluate("() => { const m = window.__hg; return null; }")

    for tab in ['sun', 'weather', 'place']:
        page.click(f'.tab[data-tab="{tab}"]'); page.wait_for_timeout(300)
        page.screenshot(path=f'{OUT}/03-{tab}.png')
    sun = page.text_content('#panel-sun')
    check('Sunrise' in sun and 'Golden hour' in sun and 'Equation of time' in sun, 'sun panel shows events & astronomy')
    page.click('#btnNow'); page.wait_for_timeout(800)
    page.evaluate("() => { const r = document.querySelector('#tlRange'); r.value = 10*3600; r.dispatchEvent(new Event('input')); }")
    page.click('.tab[data-tab="weather"]'); page.wait_for_timeout(300)
    wx = page.text_content('#panel-weather')
    check('Cloud cover' in wx and 'Hourly' in wx and ('MODEL' in wx or 'Forecast' in wx or 'REANALYSIS' in wx), 'weather panel renders model data with source badge')

    # Timeline drag
    page.evaluate("() => { const r = document.querySelector('#tlRange'); r.value = 15*3600; r.dispatchEvent(new Event('input')); }")
    page.wait_for_timeout(300)
    check(page.inner_text('#timeLabel') == '15:00', 'slider sets time')
    wx2 = page.text_content('#panel-weather')
    check('Slight rain' in wx2 or 'rain' in wx2.lower(), 'weather follows timeline (rain at 15:00 in mock)')
    page.screenshot(path=f'{OUT}/04-rain.png')

    page.click('#btnDate'); page.click('[data-preset="dec"]'); page.click('#calApply'); page.wait_for_timeout(800)
    # Jump buttons
    page.click('[data-jump="sunrise"]'); page.wait_for_timeout(200)
    t_sr = page.inner_text('#timeLabel')
    check(re.match(r'0[78]:\d\d', t_sr) is not None, f'jump to sunrise ({t_sr})')
    page.click('[data-jump="noon"]'); page.wait_for_timeout(200)
    check(page.inner_text('#timeLabel').startswith('12:'), f"jump to solar noon ({page.inner_text('#timeLabel')})")

    # Sun dial: visible and draggable
    if page.get_attribute('#sheet', 'data-state') == 'expanded': page.click('#sheetHandle'); page.wait_for_timeout(400)
    check(page.is_visible('#dial svg'), 'sun dial visible on the map')
    box = page.locator('#dial svg').bounding_box()
    page.mouse.move(box['x'] + box['width'] * 0.5, box['y'] + box['height'] * 0.5)
    before_dial = page.inner_text('#timeLabel')
    # drag to the west side of the dial (afternoon sun)
    page.mouse.down(); page.mouse.move(box['x'] + box['width'] * 0.3, box['y'] + box['height'] * 0.62, steps=4); page.mouse.up()
    page.wait_for_timeout(300)
    t_dial = page.inner_text('#timeLabel')
    check(t_dial != before_dial and int(t_dial[:2]) >= 13, f'dragging the sun on the dial moves time to afternoon ({before_dial} → {t_dial})')
    page.screenshot(path=f'{OUT}/04b-dial.png')
    page.click('#btnSunView'); page.wait_for_timeout(200)
    check('active' in (page.get_attribute('#btnSunView', 'class') or ''), 'sun view toggles on')
    page.click('#btnSunView')

    # Playback
    page.click('#btnSpeed'); page.click('#btnSpeed')  # 10 -> 30 -> 60
    before = page.inner_text('#timeLabel'); page.click('#btnPlay'); page.wait_for_timeout(1500); page.click('#btnPlay')
    after = page.inner_text('#timeLabel')
    check(before != after, f'playback advances time ({before} → {after})')

    # Future date beyond forecast
    page.click('#btnDate'); page.fill('#calYear', '2031'); page.dispatch_event('#calYear', 'change'); page.click('#calApply'); page.wait_for_timeout(800)
    page.click('.tab[data-tab="weather"]'); page.wait_for_timeout(300)
    check('No weather data for this date' in page.text_content('#panel-weather'), 'no invented weather beyond forecast range')
    page.click('#btnNow'); page.wait_for_timeout(600)

    # Save location
    page.click('.tab[data-tab="place"]'); page.wait_for_timeout(300)
    page.click('[data-act="save-point"]'); page.wait_for_selector('#slName')
    page.fill('#slName', 'Zermatt test spot'); page.fill('#slNotes', 'Morning light on the Matterhorn')
    page.click('#slSave'); page.wait_for_timeout(500)
    page.click('#btnSaved'); page.wait_for_selector('.saved-list')
    check('Zermatt test spot' in page.inner_text('.saved-list'), 'saved location listed')
    page.screenshot(path=f'{OUT}/05-saved.png')
    page.fill('#savedSearch', 'matterhorn light'); page.wait_for_timeout(200)
    check('Zermatt test spot' in page.inner_text('.saved-list') or 'No saved' in page.inner_text('.saved-list'), 'saved search filter works')
    page.fill('#savedSearch', 'morning'); page.wait_for_timeout(200)
    check('Zermatt test spot' in page.inner_text('.saved-list'), 'search matches notes')
    page.click('.modal-head [data-close]')

    # Multi point via pick
    page.click('#sheetHandle'); page.wait_for_timeout(400)
    check(page.is_visible('#btnAddPoint') and page.evaluate("getComputedStyle(document.querySelector('.fabs')).pointerEvents") != 'none', 'floating buttons usable when sheet collapsed')
    page.click('#btnAddPoint')
    page.evaluate("() => window.__hgPick({ lon: 7.7520, lat: 46.0190, height: null, agl: 0, onBuilding: false })")
    page.wait_for_timeout(2500)
    page.click('.tab[data-tab="light"]'); page.wait_for_timeout(300)
    check('Analysis points' in page.text_content('#panel-light'), 'second analysis point added')

    # Search
    page.fill('#searchInput', 'Matterh'); page.wait_for_selector('.result', timeout=5000)
    check('Matterhorn' in page.inner_text('#searchResults'), 'search suggestions from Photon')
    page.screenshot(path=f'{OUT}/06-search.png')
    page.click('.result >> nth=0'); page.wait_for_timeout(2000)
    page.fill('#searchInput', '46.0207, 7.7491'); page.wait_for_timeout(500)
    check('46.02070, 7.74910' in page.inner_text('#searchResults'), 'coordinate parsing in search')
    page.fill('#searchInput', '45°58\'35"N 7°39\'31"E'); page.wait_for_timeout(500)
    check('45.976' in page.inner_text('#searchResults'), 'DMS coordinate parsing')
    page.keyboard.press('Escape')

    # Layers & settings modals render
    if page.get_attribute('#sheet', 'data-state') == 'expanded': page.click('#sheetHandle'); page.wait_for_timeout(400)
    page.click('#btnLayers'); page.wait_for_selector('[data-seg="basemap"]'); page.screenshot(path=f'{OUT}/07-layers.png')
    page.click('[data-seg="basemap"] [data-v="dark"]'); page.click('.modal-head [data-close]')
    page.click('#btnSettings'); page.wait_for_selector('#stIon'); page.screenshot(path=f'{OUT}/08-settings.png'); page.click('.modal-head [data-close]')

    # Reload: persistence
    page.reload(); page.wait_for_selector('#boot.done', timeout=15000); page.wait_for_timeout(1500)
    page.click('#btnSaved'); page.wait_for_selector('.saved-list')
    check('Zermatt test spot' in page.inner_text('.saved-list'), 'saved locations persist across reload (IndexedDB)')
    page.click('.modal-head [data-close]')
    check(page.is_hidden('#welcome'), 'session restored from URL/session after reload')

    # Desktop layout
    page.set_viewport_size({'width': 1440, 'height': 900}); page.wait_for_timeout(600)
    page.screenshot(path=f'{OUT}/09-desktop.png')
    real_errors = [e for e in errors if 'Failed to load resource' not in e]
    check(not real_errors, f'no page errors ({real_errors[:3]})')
    b.close()

srv.shutdown()
ok = sum(1 for r in results if r[0]); print(f"\n{ok}/{len(results)} checks passed")
sys.exit(0 if ok == len(results) else 1)
