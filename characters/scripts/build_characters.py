#!/usr/bin/env python3
"""Generate the dot-map TypeScript modules (one per character).

The drawings come from the shape engine in dotlib.py or from hand-drawn
frames in ../sources/. The extension only needs the generated ../<name>.ts
files. Run scripts/check_dotmaps.py afterwards (rebuild.sh does both).

    python3 scripts/build_characters.py
"""
import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(__file__))
from dotlib import Canvas, eye_pixels, mouth_pixels  # noqa: E402

OUT = os.path.join(os.path.dirname(__file__), '..')
G = 23  # exclusive ground line (outline row of the feet is row 23 at 24px)


def round(x):  # noqa: A001  half-up rounding (builtin round() is banker's rounding and jitters)
    return int(math.floor(x + 0.5))


# ---------------------------------------------------------------- poses ----
# Shared timeline. Keys: dy (up is negative), sq (squash), lx (lean), al/ar
# (arm 0 down,1 out,2 up), lg (legs), eye, mouth, s (sway), dr (bun ear droop),
# fx (extras). Jump height is limited so every frame keeps row 0 empty.
STATES = {
    'idle': [
        dict(),
        dict(sq=0.8, s=1),
    ],
    'dance': [
        dict(lx=-1, sq=1, al=2, ar=0, lg='L', eye='o', mouth='s', s=-2),
        dict(dy=-2, al=2, ar=2, lg='tuck', eye='^', mouth='d', s=0),
        dict(lx=1, sq=1, al=0, ar=2, lg='R', eye='o', mouth='s', s=2),
        dict(dy=-2, al=1, ar=1, lg='tuck', eye='^', mouth='d', s=0),
    ],
    'jump': [
        dict(sq=1.6, al=0, ar=0, lg='wide', eye='o', mouth='f', s=1),
        dict(dy=-2, sq=-1, al=2, ar=2, lg='tuck', eye='o', mouth='o', s=-2),
        dict(dy=-3, al=1, ar=1, lg='tuck', eye='^', mouth='d', s=0),
        dict(sq=1.6, al=1, ar=1, lg='wide', eye='o', mouth='f', s=2, fx=['dust']),
    ],
    'collapse': [
        dict(lx=1, sq=1.2, al=1, ar=1, lg='wide', eye='>', mouth='w', s=3, fx=['star']),
        dict(sq=2.6, al=0, ar=0, lg='sit', eye='x', mouth='w', s=4, fx=['sweat']),
        dict(lx=-1, sq=3.0, al=0, ar=0, lg='sit', eye='x', mouth='f', s=4, fx=['sweat']),
    ],
}

# Per-character replacements for individual states.
OVERRIDES = {
    'bun': {
        # visible sequence: stagger on feet, half sit, slumped loaf; ears fold back gradually
        'collapse': [
            dict(lx=1, sq=1.2, al=1, ar=1, lg='wide', eye='>', mouth='w', s=2, dr=1, fx=['star']),
            dict(sq=3.4, al=0, ar=0, lg='sit', eye='x', mouth='w', s=0, dr=2, fx=['sweat']),
            dict(lx=0, sq=4.4, al=0, ar=0, lg='sit', eye='x', mouth='f', s=0, dr=2, fx=['sweat']),
        ],
    },
    'jelly': {
        'idle': [dict(), dict(sq=0.5, s=1)],
    },
}


def P(p, key, default=0):
    return p.get(key, default)


def eyes_and_mouth(cv, p, exl, exr, ey, mx, my, dark='e', hi=True, mouth=True, mdark='e'):
    kind = P(p, 'eye', 'o')
    for ex, side in ((exl, -1), (exr, 1)):
        d, _ = eye_pixels(kind, ex, ey, side)
        cv.paint(cv.px(d), dark)
        if kind in ('o', 'O') and hi and cv.n == 24:
            cv.paint(cv.px([(ex, ey)]), 'w')
    if mouth:
        m = P(p, 'mouth', 's')
        if m == 's' and kind in ('x', '>'):
            m = 'w'
        cv.paint(cv.px(mouth_pixels(m, mx, my)), mdark)


def fx(cv, p, x, y):
    """Queue extras. Sweat and star are positioned in render() next to the
    finished silhouette (at least one empty column between body and effect,
    with a dark ring so they read on light backgrounds). Dust is fixed."""
    for f in P(p, 'fx', []):
        if f in ('sweat', 'star'):
            cv.late_fx.append(f)
        elif f == 'dust':
            cv.late.append(([(3, 22), (4, 21), (2, 21), (20, 22), (19, 21), (21, 21)], 'u'))


EFFECT_SHAPES = {
    'sweat': ([(0, 0), (0, 1), (0, 2)], 'x'),
    'star': ([(0, -1), (-1, 0), (0, 0), (1, 0), (0, 1)], 'y'),
}


def place_effect(cv, kind):
    """Put a sweat drop / star near the upper right (else upper left) of the
    body: core cells and their dark ring stay inside columns 1..n-2, rows 1..n-2,
    never touch a body pixel, and keep one empty column to the body."""
    n = cv.n
    body = {(x, y) for y in range(n) for x in range(n) if cv.g[y][x] is not None}
    if not body:
        return
    near = {(x + dx, y + dy) for x, y in body for dx in (-1, 0, 1) for dy in (-1, 0, 1)}
    core_off, color = EFFECT_SHAPES[kind]
    top = min(y for _, y in body)
    xs = [x for x, _ in body]
    best = None
    for relax in (0, 1):
        for y in range(1, n - 1):
            for x in range(1, n - 1):
                core = {(x + dx, y + dy) for dx, dy in core_off}
                ring = {(a + dx, b + dy) for a, b in core for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1))} - core
                cells = core | ring
                if any(not (1 <= a <= n - 2 and 1 <= b <= n - 2) for a, b in cells):
                    continue
                if cells & body or (not relax and ring & near):
                    continue
                if relax and core & near:
                    continue
                dist = min(max(abs(a - bx), abs(b - by)) for a, b in core for bx, by in body)
                side = 0 if x >= (min(xs) + max(xs)) / 2 else 1
                score = (dist, side, abs(y - (top + 1)))
                if best is None or score < best[0]:
                    best = (score, core, ring, color)
        if best:
            break
    if best:
        _, core, ring, color = best
        for a, b in ring:
            cv.g[b][a] = 'k'
        for a, b in core:
            cv.g[b][a] = color


def legs_xy(lg, cx, base_y, spread=3.5):
    """Foot centres (left, right) for a leg pose."""
    if lg == 'L':
        return (cx - spread - 0.5, base_y - 2.2), (cx + spread, base_y)
    if lg == 'R':
        return (cx - spread, base_y), (cx + spread + 0.5, base_y - 2.2)
    if lg == 'tuck':
        return (cx - spread + 0.5, base_y - 1.2), (cx + spread - 0.5, base_y - 1.2)
    if lg == 'wide':
        return (cx - spread - 1.5, base_y), (cx + spread + 1.5, base_y)
    if lg == 'sit':
        return (cx - spread - 3.0, base_y), (cx + spread + 3.0, base_y)
    return (cx - spread, base_y), (cx + spread, base_y)


# ------------------------------------------------------------- kidori ------
# Eye columns (offsets from the body axis) so left/right eyes mirror about the axis.
KIDORI_EYE_X = {'i': (-5, 4), '^': (-4, 2), 'x': (-4, 3), '>': (-5, 3), 'b': (-5, 3)}


def kidori_small(cv, p):
    dy, sq, lx, s = P(p, 'dy'), P(p, 'sq'), P(p, 'lx'), P(p, 's')
    bb = 22 + dy
    H = 14.0 - 1.2 * sq
    # egg: wider belly than head; belly, side line and feet stay put while idle breathes (only the head rises and falls)
    ry_b, rx_b = max(5.2 - 0.5 * max(sq - 1.0, 0.0), 3.0), 8.0 + 0.45 * max(sq - 1.0, 0.0)
    cy_b = bb - ry_b
    ry_t, rx_t = 4.2, 7.3
    cy_t = bb - H + ry_t
    cx_t = 12 + lx
    # feet (cream); tucked feet stay visible just below the belly
    lg = P(p, 'lg', 'st')
    fl, fr = legs_xy(lg, 12, bb + 0.2, 3.6)
    if lg == 'tuck':
        fl, fr = (fl[0], bb + 0.7), (fr[0], bb + 0.7)
    for fx_, fy_ in (fl, fr):
        cv.paint(cv.ellipse(fx_, fy_, 2.4, 1.3), 'c')
    # body (egg), then a small body-coloured crest grown from the real top edge
    body = cv.ellipse(12, cy_b, rx_b, ry_b) | cv.ellipse(cx_t, cy_t, rx_t, ry_t)
    cv.paint(body, 'a', outline=True)
    cv.paint({q for q in body if q[1] >= int((bb - 3.0) * cv.k) and q[1] < int(bb * cv.k)}, 'b')
    top = {}
    for x, y in body:
        top[x] = min(top.get(x, 99), y)
    cxi = round(cx_t)
    crest = []
    # three separate strands fanning out of the head top: centre (2px wide, tallest),
    # left and right leaning outwards; columns are relative to the body axis
    for dxs, h, lean in ((-1, 3, 0), (0, 3, 0), (-3, 2, -1), (2, 2, 1)):
        gx_s = int((cxi + dxs + 0.5) * cv.k)
        if gx_s not in top:
            continue
        base = top[gx_s]
        for k in range(h):
            col = gx_s + (lean if k == h - 1 and h == 2 else 0)
            crest.append((col, base - 1 - k))
    cv.paint(set(c for c in crest if 0 <= c[1] < cv.n and 0 <= c[0] < cv.n), 'a')
    # tiny wings, nearly body-coloured and mostly sunk into the body
    for side, arm in ((-1, P(p, 'al')), (1, P(p, 'ar'))):
        sx, sy = 12 + side * (rx_b - 2.1), cy_b - 1.0
        if arm == 0:
            hx, hy = sx + side * 0.5, sy + 3.2
        elif arm == 1:
            hx, hy = sx + side * 3.0, sy - 0.8
        else:
            hx, hy = sx + side * 1.4, sy - 4.5
        wing = cv.capsule(sx, sy, hx, hy, 1.1)
        cv.paint(wing & body if arm == 0 else wing, 'b')  # resting wings never poke out of the body
    # face: small slim eyes set wide apart, blush, long cream beak
    kind = P(p, 'eye', 'o')
    kind = 'i' if kind == 'o' else kind
    ox_l, ox_r = KIDORI_EYE_X[kind]
    ey = round(cy_t - 0.5)
    exl, exr = round(cx_t + ox_l), round(cx_t + ox_r)
    eyes_and_mouth(cv, dict(p, eye=kind), exl, exr, ey, 0, 0, mouth=False)
    cx = round(cx_t)
    cv.paint(cv.px([(cx - 6, ey + 2), (cx - 5, ey + 2), (cx + 4, ey + 2), (cx + 5, ey + 2)]), 'd')
    bl = max(round(6.0 - 0.8 * sq), 2)
    bx, by = cx - 1, ey + 1
    pix = [(bx, by + i) for i in range(bl)] + [(bx + 1, by + i) for i in range(bl - 1)]
    cv.paint(cv.px(pix), 'c')
    fx(cv, p, cx + 8, round(cy_t) - 6)


# ---------------------------------------------------------------- bun ------
def bun(cv, p):
    dy, sq, lx, s = P(p, 'dy'), P(p, 'sq') * 0.55, P(p, 'lx'), P(p, 's')
    dr = P(p, 'dr', 0)
    ry, rx = 5.6 - 0.9 * sq, 6.6 + 0.45 * sq
    bottom = 21.6 + dy
    cy = bottom - ry
    cx = 12 + lx
    top = cy - ry

    # ears sit behind the body; same length and inner-ear stripe in every pose
    for side in (-1, 1):
        if dr == 2:
            continue  # slumped: long lop ears are drawn in front, down the sides
        ex, ey0 = cx + side * 3.3, top + 2.0
        if dr == 0:
            dx_, dy_ = 0.18 * s, -1.0
        elif dr == 1:
            dx_, dy_ = side * 0.8, -0.6
        else:
            dx_, dy_ = side * 1.0, -0.35
            ex, ey0 = cx + side * 3.0, top + 1.6
        n_ = math.hypot(dx_, dy_)
        L = 5.2 if dr == 0 else 3.4
        tx, ty_ = ex + dx_ / n_ * L, ey0 + dy_ / n_ * L
        cv.paint(cv.capsule(ex, ey0, tx, ty_, 1.6), 'a', outline=True)
        cv.paint(cv.capsule(ex + (tx - ex) * 0.25, ey0 + (ty_ - ey0) * 0.25,
                            ex + (tx - ex) * 0.75, ey0 + (ty_ - ey0) * 0.75, 0.6), 'c')
    # feet
    fl, fr = legs_xy(P(p, 'lg', 'st'), 12, bottom + 0.4, 3.4)
    for fx_, fy_ in (fl, fr):
        cv.paint(cv.ellipse(fx_, fy_, 2.2, 1.3), 'b', outline=True)
    body = cv.ellipse(cx, cy, rx, ry)
    cv.paint(body, 'a', outline=True)
    cv.paint({q for q in body if q[1] >= int((bottom - 1.6) * cv.k)}, 'b')
    # arms
    for side, arm in ((-1, P(p, 'al')), (1, P(p, 'ar'))):
        sx, sy = cx + side * (rx - 1.7), cy + 0.3
        if arm == 0:
            hx, hy = sx + side * 1.0, sy + 3.2
        elif arm == 1:
            hx, hy = sx + side * 2.8, sy - 0.2
        else:
            hx, hy = sx + side * 2.0, sy - 5.6
        cv.paint(cv.capsule(sx, sy, hx, hy, 1.4), 'a')
    if dr == 2:  # lop ears hang down the sides of the slumped body, clear of the X eyes
        for side, off in ((-1, 7.2), (1, 7.0)):
            bx_, tx_ = cx + side * (off - 0.4), cx + side * off
            cv.paint(cv.capsule(bx_, top + 0.6, tx_, top + 6.8, 1.15), 'a', outline=True)
            cv.paint(cv.capsule(bx_, top + 1.8, tx_, top + 5.6, 0.45), 'c')
    # face
    exl, exr = round(cx - 4), round(cx + 2)
    ey = round(cy - 1.2)
    eyes_and_mouth(cv, p, exl, exr, ey, round(cx) - 0, ey + 3, dark='e', mdark='e')
    cv.paint(cv.px([(exl - 1, ey + 3), (exl, ey + 3), (exr + 1, ey + 3), (exr + 2, ey + 3)]), 'c')
    fx(cv, p, round(cx + rx) + 1, round(top) + 1)


BUN_PAL = dict(o='#3A2E4F', a='#F6EEE6', b='#D3C1D8', c='#F59DB2', e='#2A2238',
               w='#FFFFFF', x='#3FB4F5', y='#FFC21A', u='#9A8D7A', k='#26385C')


# -------------------------------------------------------------- robot ------
# Everything is symmetric about pixel column 11 (axis x = 11.5): head 13 wide,
# torso 9 wide, legs 3 wide, one-pixel antenna pole.
def robot(cv, p):
    dy, sq, lx, s = max(P(p, 'dy'), -2), max(P(p, 'sq'), 0), P(p, 'lx'), P(p, 's')
    if P(p, 'eye') == 'x':
        lx = 0  # the slumped head stays put so the last frames do not shuffle sideways
    gb = G + dy
    cxr = 11.5
    th = max(round(5 - sq * 1.1), 2)
    ttop = gb - 2 - th
    HH = 8
    htop = ttop - HH
    hc = cxr + lx
    kind = P(p, 'eye', 'o')
    # antenna: fixed pole, only sways in the lively frames
    px_ = round(hc - 0.5)
    if kind == 'x':
        cv.paint(cv.px([(px_, htop - 1), (px_ + 1, htop - 1), (px_ + 2, htop - 1)]), 'o')
        cv.paint(cv.rect(px_ + 3, htop - 2, px_ + 6, htop), 'c', outline=True)
    else:
        d = (1 if s > 0 else -1) if abs(s) >= 2 else 0
        cv.paint(cv.px([(px_, htop - 1), (px_ + d, htop - 2)]), 'o')
        cv.paint(cv.rect(px_ + d - 1, htop - 4, px_ + d + 2, htop - 2), 'c', outline=True)
    # legs stay attached under the torso (lifted legs just get shorter)
    lg = P(p, 'lg', 'st')
    lift_l = 1 if lg in ('L', 'tuck') else 0
    lift_r = 1 if lg in ('R', 'tuck') else 0
    off = {'wide': 1, 'sit': 1}.get(lg, 0)
    cv.paint(cv.rect(7 - off, gb - 2 - lift_l, 10 - off, gb - lift_l), 'b', outline=True)
    cv.paint(cv.rect(13 + off, gb - 2 - lift_r, 16 + off, gb - lift_r), 'b', outline=True)
    # torso is fixed on the axis; only the head leans
    cv.paint(cv.rect(7, ttop, 16, ttop + th), 'a', outline=True)
    cv.paint(cv.rect(7, ttop + th - 1, 16, ttop + th), 'b')
    if th >= 4:
        cv.paint(cv.rect(10, ttop + 1, 13, ttop + 3), 'c')
    # arms (drawn before the head so raised hands read beside it)
    if kind == 'x':  # slumped: hands rest on the ground beside the legs
        for x0 in (2, 20):
            cv.paint(cv.rect(x0, gb - 3, x0 + 2, gb - 1), 'c', outline=True)
    else:
        for side, arm in ((-1, P(p, 'al')), (1, P(p, 'ar'))):
            sx, sy = cxr + side * 4.5, ttop + 1.3
            if arm == 0:
                hx_, hy_ = sx + side * 1.2, min(sy + 3.0, gb - 4)
            elif arm == 1:
                hx_, hy_ = sx + side * 3.8, sy - 0.5
            else:
                hx_, hy_ = sx + side * 3.0, sy - 5.0
            cv.paint(cv.capsule(sx, sy, hx_, hy_, 1.2), 'b', outline=True)
            cv.paint(cv.rect(hx_ - 1, hy_ - 1, hx_ + 1, hy_ + 1), 'c')
    # head with chamfered top corners, face screen with LED eyes and mouth
    hl, hr = hc - 6.5, hc + 6.5
    head = cv.rect(hl, htop, hr, ttop)
    cut = cv.px([(round(hl), htop), (round(hr) - 1, htop)]) if cv.n == 24 else set()
    cv.paint(head - cut, 'a', outline=True)
    cv.paint(cv.rect(hl, ttop - 1, hr, ttop), 'b')
    cv.paint(cv.px([(round(hl) + 1, htop + 1), (round(hl) + 2, htop + 1)]), 'w')
    cv.paint(cv.rect(hc - 5.5, htop + 1, hc + 5.5, htop + 6), 'd')
    exl, exr = round(hc - 4.5), round(hc + 2.5)
    ey = htop + 1 + (1 if kind in ('x', '>') else 0)
    eyes_and_mouth(cv, dict(p, eye=kind), exl + (1 if kind == 'x' else 0), exr, ey,
                   round(hc - 0.5), htop + 4, dark='e', hi=False, mdark='e')
    fx(cv, p, round(hc) + 8, htop)


ROBOT_PAL = dict(o='#1F2D40', a='#86BFE0', b='#4F86AD', c='#FFC857', d='#1E2A3A',
                 e='#6CF0E0', w='#DFF4FF', x='#3FB4F5', y='#FFC21A', u='#9A8D7A', k='#26385C')


# -------------------------------------------------------------- jelly ------
# Violet body (not pink) with kidori's slim wide-set eyes. Tentacle shapes stay fixed in the idle loop.
def jelly(cv, p):
    dy, sq, lx, s = P(p, 'dy'), max(P(p, 'sq'), 0), P(p, 'lx'), P(p, 's')
    gb = G + dy
    L = max(5.4 - 1.7 * sq, 0.8)
    db = gb - L
    ry, rx = max(6.4 - 1.1 * sq, 3.2), min(7.4 + 0.8 * sq, 8.6)
    cy = db - ry * 0.72
    cx = 12 + lx
    lg = P(p, 'lg', 'st')
    wob = {'st': [0, 0, 0], 'L': [-2, 1, 1], 'R': [-1, -1, 2], 'tuck': [0, 0, 0],
           'wide': [-2, 0, 2], 'sit': [-2, 0, 2]}[lg]
    tentacles = []
    for i, tx in enumerate((cx - 5.2, cx, cx + 5.2)):
        w = wob[i]
        lift = 1.2 if lg == 'tuck' else 0
        if L < 2:
            tentacles.append(cv.ellipse(tx + w * 0.8, gb - 1.6, 1.7, 1.0))
            continue
        tentacles.append(cv.capsule(tx, db - 2, tx + w * 0.9, db + L * 0.5, 1.25)
                         | cv.capsule(tx + w * 0.9, db + L * 0.5, tx + w * 1.5, gb - 1.3 - lift, 1.25))
    dome = {q for q in cv.ellipse(cx, cy, rx, ry) if q[1] + 0.5 < db * cv.k}
    dome |= cv.rect(cx - rx + 0.5, db - 1.6, cx + rx - 0.5, db)
    cv.paint(dome, 'a', outline=True)
    cv.paint({q for q in dome if q[1] >= int((db - 1.0) * cv.k) or (q[0] >= int((cx + rx - 2.4) * cv.k) and q[1] >= int(cy * cv.k))}, 'b')
    for t in tentacles:  # painted after the dome without an outline: they grow out of it
        cv.paint(t, 'b')
    if ry > 5.0:  # highlight crescent
        hx0, hy0 = cx - rx * 0.55, cy - ry * 0.6
        cv.paint(cv.px([(round(hx0), round(hy0)), (round(hx0) + 1, round(hy0) - 1), (round(hx0) + 2, round(hy0) - 1),
                        (round(hx0) - 1, round(hy0) + 1)]), 'c')
    gy = cy - ry
    cv.paint(cv.px([(round(cx - 0.5 + s * 0.0), round(gy) - 1), (round(cx - 0.5), round(gy) - 2)]), 'y')
    # two eyes with the same rules as kidori: 1x2px slim eyes set wide apart,
    # arch when happy, X when dizzy, '>' squint when hurt
    kind = P(p, 'eye', 'o')
    kind = 'i' if kind == 'o' else kind
    ox_l, ox_r = KIDORI_EYE_X[kind]
    ey = round(cy - 1.5)
    eyes_and_mouth(cv, dict(p, eye=kind), round(cx + ox_l), round(cx + ox_r), ey, 0, 0, mouth=False)
    if ry > 5.0:
        my = ey + 3
        m = P(p, 'mouth', 's')
        c0 = round(cx) - 1
        pts = {'s': [(c0, my), (c0 + 1, my)], 'f': [(c0, my), (c0 + 1, my)],
               'd': [(c0 - 1, my), (c0 + 2, my), (c0, my + 1), (c0 + 1, my + 1)],
               'o': [(c0, my), (c0 + 1, my), (c0, my + 1), (c0 + 1, my + 1)] if my + 1 < round(db) else [(c0, my), (c0 + 1, my)],
               'w': [(c0 - 1, my + 1), (c0, my), (c0 + 1, my), (c0 + 2, my + 1)]}[m]
        cv.paint(cv.px(pts), 'e')
    fx(cv, p, round(cx + rx) + 1, round(cy - ry) + 1)


JELLY_PAL = dict(o='#2E1A5C', a='#A98BFF', b='#7C5CE0', c='#DCCBFF',
                 e='#1A0E2E', w='#FFFFFF', x='#3FB4F5', y='#FFE066', u='#9A8D7A', k='#26385C')


CHARACTERS = [
    dict(name='kidori', fn=kidori_small, source='sources/kidori.txt',
         desc='키돌이: 갈색 키위새 캐릭터의 도트 버전.'),
    dict(name='bun', fn=bun, pal=BUN_PAL,
         desc='번: 귀가 길고 둥근 작은 토끼형 동물.'),
    dict(name='boxbot', fn=robot, pal=ROBOT_PAL,
         desc='박스봇: 안테나와 LED 얼굴 화면이 달린 네모난 로봇.'),
    dict(name='jelly', fn=jelly, pal=JELLY_PAL,
         desc='젤리: 가는 두 눈에 촉수 세 가닥으로 서는 추상적인 보라색 해파리 정령.'),
]


def fill_pockets(cv, max_size=4):
    """Fill tiny enclosed transparent pockets (e.g. the notch where two
    tentacle outlines merge) with the outline colour so no pixel of the
    terminal background shows through the middle of a sprite."""
    n = cv.n
    seen = set()
    open_ = lambda x, y: cv.g[y][x] in (None, 'u', 'x')  # noqa: E731
    stack = [(i, j) for i in range(n) for j in (0, n - 1)] + [(j, i) for i in range(n) for j in (0, n - 1)]
    while stack:
        x, y = stack.pop()
        if (x, y) in seen or not (0 <= x < n and 0 <= y < n) or not open_(x, y):
            continue
        seen.add((x, y))
        stack += [(x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)]
    left = {(x, y) for y in range(n) for x in range(n) if cv.g[y][x] is None and (x, y) not in seen}
    while left:
        comp, stack = set(), [left.pop()]
        while stack:
            x, y = stack.pop()
            comp.add((x, y))
            for q in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
                if q in left:
                    left.discard(q)
                    stack.append(q)
        if len(comp) <= max_size:
            for x, y in comp:
                cv.g[y][x] = 'o'


def render(fn, size, pose):
    cv = Canvas(size)
    cv.late = []
    cv.late_fx = []
    fn(cv, pose)
    cv.finish()
    if size == 24:
        for kind in cv.late_fx:
            place_effect(cv, kind)
    for pts, color in cv.late:
        # dust only lands on empty cells and never between two body pixels
        cv.paint({q for q in cv.px(pts) if color != 'u' or cv.g[q[1]][q[0]] is None}, color)
    fill_pockets(cv)
    return cv.rows(), cv.bbox()


def build_states(name, fn, size):
    out = {}
    for st, poses in STATES.items():
        poses = OVERRIDES.get(name, {}).get(st, poses)
        out[st] = [render(fn, size, pose)[0] for pose in poses]
    return out


def load_drawn_states(source):
    with open(os.path.join(OUT, source), encoding='utf-8') as f:
        palette_block, *frame_blocks = re.split(r'\n(?:[ \t]*\n)+', f.read().strip())
    palette = {}
    for line in palette_block.splitlines():
        entry = re.fullmatch(r'([a-z])=(#[0-9a-fA-F]{6})', line)
        if not entry or entry[1] in palette:
            raise ValueError(f'{source}: invalid or duplicate palette entry {line!r}')
        palette[entry[1]] = entry[2]

    states = {state: [] for state in STATES}
    expected = [(state, i) for state, poses in STATES.items() for i in range(len(poses))]
    keys = set(palette) | {'.'}
    for n, (state, i) in enumerate(expected):
        tag = f'[{state} {i}]'
        if n == len(frame_blocks):
            raise ValueError(f'{source}: missing frame {tag} at end of file')
        header, *rows = frame_blocks[n].splitlines()
        if header != tag or len(rows) != 24:
            raise ValueError(f'{source}: expected {tag} and 24 rows, got {header!r} and {len(rows)} rows')
        for y, row in enumerate(rows):
            if len(row) != 24 or set(row) - keys:
                raise ValueError(f'{source}: {tag} row {y} must contain 24 palette keys or dots')
        states[state].append(rows)
    if len(frame_blocks) > len(expected):
        header = frame_blocks[len(expected)].splitlines()[0]
        state, i = expected[-1]
        raise ValueError(f'{source}: unexpected frame block {header!r} after [{state} {i}]')
    return palette, states


def ts_dump(name, desc, pal, states24, states16, source=None):
    def fmt_states(states, ind):
        lines = []
        for st, frames in states.items():
            lines.append(f'{ind}"{st}": [')
            for fr in frames:
                lines.append(f'{ind}  [')
                for i, row in enumerate(fr):
                    comma = ',' if i < len(fr) - 1 else ''
                    lines.append(f'{ind}    "{row}"{comma}')
                lines.append(f'{ind}  ],')
            lines[-1] = lines[-1].rstrip(',')
            lines.append(f'{ind}],')
        lines[-1] = lines[-1].rstrip(',')
        return '\n'.join(lines)

    used = set()
    for states in (states24, states16):
        for frames in states.values():
            for fr in frames:
                for row in fr:
                    used |= set(row)
    used.discard('.')
    if missing := used - set(pal):
        raise ValueError(f'{name}: missing palette keys {sorted(missing)}')
    pal_json = ',\n'.join(f'    "{k}": "{v}"' for k, v in pal.items() if k in used)
    edit_hint = f'edit {source}, not this file, for 24px frames.' if source else 'edit the generator, not this file.'
    return f'''// {desc}
// "." = transparent. Rows are strings of palette keys. Generated by
// scripts/build_characters.py; {edit_hint}
// States: idle (2, slow loop), dance (4, one per beat), jump (4, one-shot),
// collapse (3, one-shot, hold the last frame). Row 0 and the first/last column
// are always empty; the last row (23) holds only the ground outline.
export const {name} = {{
  "name": "{name}",
  "size": 24,
  "palette": {{
{pal_json}
  }},
  "states": {{
{fmt_states(states24, '    ')}
  }},
  "small": {{
    "size": 16,
    "states": {{
{fmt_states(states16, '      ')}
    }}
  }}
}} as const;

export default {name};
'''


def main():
    for c in CHARACTERS:
        source = c.get('source')
        if source:
            palette, s24 = load_drawn_states(source)
        else:
            palette, s24 = c['pal'], build_states(c['name'], c['fn'], 24)
        s16 = build_states(c['name'], c['fn'], 16)
        with open(os.path.join(OUT, c['name'] + '.ts'), 'w') as f:
            f.write(ts_dump(c['name'], c['desc'], palette, s24, s16, source))
        print('wrote', c['name'] + '.ts')


if __name__ == '__main__':
    main()
