"""Tiny pixel-art drawing engine used by build_characters.py.

All coordinates are given in a 24x24 design grid. A Canvas with size 16 scales
every shape by 16/24 and rasterises it again (it does not resample pixels),
so the 16x16 variant stays crisp with the same 1px outline.
"""
import math


class Canvas:
    def __init__(self, size=24):
        self.n = size
        self.k = size / 24.0
        self.g = [[None] * size for _ in range(size)]
        self.dirty_out = False

    # ---- shape rasterisers (return sets of target-grid pixels) ----
    def _clip(self, pts):
        n = self.n
        return {(x, y) for x, y in pts if 0 <= x < n and 0 <= y < n}

    def ellipse(self, cx, cy, rx, ry, clip_y=None):
        k = self.k
        cx, cy, rx, ry = cx * k, cy * k, max(rx * k, 0.6), max(ry * k, 0.6)
        out = set()
        for y in range(self.n):
            for x in range(self.n):
                px, py = x + 0.5, y + 0.5
                if ((px - cx) / rx) ** 2 + ((py - cy) / ry) ** 2 <= 1.0:
                    out.add((x, y))
        if clip_y is not None:
            cy_ = clip_y * k
            out = {p for p in out if p[1] + 0.5 < cy_}
        return self._clip(out)

    def rect(self, x0, y0, x1, y1):
        k = self.k
        out = set()
        for y in range(self.n):
            for x in range(self.n):
                px, py = x + 0.5, y + 0.5
                if x0 * k <= px < x1 * k and y0 * k <= py < y1 * k:
                    out.add((x, y))
        if not out:  # never let a part vanish at small sizes
            out.add((int((x0 + x1) / 2 * k), int((y0 + y1) / 2 * k)))
        return self._clip(out)

    def capsule(self, x0, y0, x1, y1, r):
        k = self.k
        x0, y0, x1, y1, r = x0 * k, y0 * k, x1 * k, y1 * k, max(r * k, 0.55)
        dx, dy = x1 - x0, y1 - y0
        L2 = dx * dx + dy * dy
        out = set()
        for y in range(self.n):
            for x in range(self.n):
                px, py = x + 0.5, y + 0.5
                t = 0 if L2 == 0 else max(0, min(1, ((px - x0) * dx + (py - y0) * dy) / L2))
                qx, qy = x0 + t * dx, y0 + t * dy
                if (px - qx) ** 2 + (py - qy) ** 2 <= r * r:
                    out.add((x, y))
        return self._clip(out)

    def px(self, pts):
        """Single pixels given in design coordinates."""
        k = self.k
        out = set()
        for x, y in pts:
            out.add((int((x + 0.5) * k), int((y + 0.5) * k)))
        return self._clip(out)

    # ---- painting ----
    def paint(self, pix, color, outline=False, outline_color='o'):
        for x, y in pix:
            self.g[y][x] = color
        if outline:
            ring = set()
            for x, y in pix:
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    q = (x + dx, y + dy)
                    if q not in pix and 0 <= q[0] < self.n and 0 <= q[1] < self.n:
                        if self.g[q[1]][q[0]] is not None:
                            ring.add(q)
            for x, y in ring:
                self.g[y][x] = outline_color

    def finish(self, outline_color='o'):
        """Outer silhouette outline (4-neighbour) around everything painted."""
        n = self.n
        add = []
        for y in range(n):
            for x in range(n):
                if self.g[y][x] is None:
                    for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        a, b = x + dx, y + dy
                        if 0 <= a < n and 0 <= b < n and self.g[b][a] not in (None, outline_color):
                            add.append((x, y))
                            break
        for x, y in add:
            self.g[y][x] = outline_color
        return self

    def rows(self):
        return [''.join(c if c else '.' for c in row) for row in self.g]

    def bbox(self):
        pts = [(x, y) for y in range(self.n) for x in range(self.n) if self.g[y][x]]
        if not pts:
            return None
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        return min(xs), min(ys), max(xs), max(ys)


# ---- shared face helpers (design coordinates, integer pixel positions) ----
def eye_pixels(kind, ex, ey, side):
    """side: -1 left eye, +1 right eye. Returns (dark_pixels, white_pixels)."""
    if kind == 'o':   # 2x2 with a highlight pixel
        return [(ex, ey), (ex + 1, ey), (ex, ey + 1), (ex + 1, ey + 1)], []
    if kind == 'O':   # 2x3 tall with highlight
        return [(ex, ey), (ex + 1, ey), (ex, ey + 1), (ex + 1, ey + 1), (ex, ey + 2), (ex + 1, ey + 2)], []
    if kind == 'i':   # slim 1x2 eye (no highlight)
        return [(ex, ey), (ex, ey + 1)], []
    if kind == 'b':   # blink / closed line
        return [(ex, ey + 1), (ex + 1, ey + 1)], []
    if kind == '^':   # happy arch
        return [(ex - 1, ey + 1), (ex, ey), (ex + 1, ey), (ex + 2, ey + 1)], []
    if kind == 'x':   # dizzy cross
        return [(ex - 1, ey - 1), (ex + 1, ey - 1), (ex, ey), (ex - 1, ey + 1), (ex + 1, ey + 1)], []
    if kind == '>':   # ouch squint, points inward
        if side < 0:
            return [(ex, ey - 1), (ex + 1, ey), (ex, ey + 1)], []
        return [(ex + 1, ey - 1), (ex, ey), (ex + 1, ey + 1)], []
    raise ValueError(kind)


def mouth_pixels(kind, mx, my):
    if kind == 's':
        return [(mx - 1, my), (mx + 1, my), (mx, my + 1)]
    if kind == 'o':
        return [(mx, my), (mx + 1, my), (mx, my + 1), (mx + 1, my + 1)]
    if kind == 'f':
        return [(mx - 1, my), (mx, my)]
    if kind == 'w':
        return [(mx, my), (mx - 1, my + 1), (mx + 1, my + 1)]
    if kind == 'd':   # big grin (open smile)
        return [(mx - 1, my), (mx, my), (mx + 1, my), (mx, my + 1)]
    return []
