/* --------------------------------------------------------------------------
   Skills map, skills matrix and skill pop-up

   Map: six fixed discipline hubs sit on a ring, and every skill hangs off its
   hub on a spring (stronger skill = shorter spring, bigger dot). A skill with
   "also" disciplines gets a weaker dashed spring to each extra hub, so it
   settles between them. Labels collide as boxes, the cursor nudges nodes
   aside, and the node under the cursor is pinned so it can be clicked. The
   starting positions are seeded, so the layout is the same on every visit at
   a given width.

   The graph is built from the plain list in _includes/skills-map.html, which
   stays the view for phones (< 700px, via CSS) and for no-JS visitors.

   Any [data-skill-id] button - graph node, list chip or matrix chip - opens
   the pop-up from _includes/skill-dialog.html.

   Plain rAF and DOM, no dependencies, same as script.js.
   -------------------------------------------------------------------------- */
(function () {
    'use strict';

    var SVG_NS = 'http://www.w3.org/2000/svg';
    var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    var DOT = { 1: 7, 2: 10, 3: 13, 4: 17 };      // dot diameter by level, px
    var REST = { 1: 150, 2: 125, 3: 100, 4: 80 };  // spring length to own hub, px
    var ALSO_REST = 1.7;                           // "also" springs are this much longer...
    var K_OWN = 0.012, K_ALSO = 0.004;             // ...and this much weaker
    var DAMPING = 0.7;
    var SETTLE_TICKS = 600;                        // run before first paint
    var AFTER_LEAVE_FRAMES = 90;                   // keep simulating after the cursor leaves
    // The cursor parts nodes it passes, but a node it is reaching for (within
    // CURSOR_HOLD of its box) holds still, so it can always be clicked.
    var CURSOR_RADIUS = 120, CURSOR_HOLD = 36, CURSOR_PUSH = 1;
    var GAP_X = 8, GAP_Y = 4, EDGE = 6;
    var SEED = 20261214;

    function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
    function each(list, fn) { Array.prototype.forEach.call(list, fn); }

    // mulberry32: tiny seeded PRNG, so the layout never reshuffles between visits.
    function seeded(seed) {
        return function () {
            seed = seed + 0x6D2B79F5 | 0;
            var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    /* ======================================================================
       Map
       ====================================================================== */
    function initMap(root) {
        var stage = root.querySelector('[data-skills-stage]');
        var list = root.querySelector('[data-skills-list]');
        if (!stage || !list) { return; }

        var levelNames = {};
        JSON.parse(root.dataset.levels || '[]').forEach(function (l) { levelNames[l.level] = l.name; });

        var groupsById = {};
        var groups = Array.prototype.map.call(list.querySelectorAll('[data-group-id]'), function (el, i) {
            var g = { id: el.dataset.groupId, name: el.dataset.groupName, color: el.dataset.color, index: i };
            groupsById[g.id] = g;
            return g;
        });

        var skills = Array.prototype.map.call(list.querySelectorAll('[data-skill-id]'), function (el) {
            return {
                id: el.dataset.skillId,
                name: el.textContent.trim(),
                group: groupsById[el.dataset.group],
                level: Number(el.dataset.level),
                learning: el.hasAttribute('data-learning'),
                also: (el.dataset.also || '').split(' ').filter(Boolean)
                    .map(function (id) { return groupsById[id]; }).filter(Boolean)
            };
        }).filter(function (s) { return s.group; });

        root.classList.add('is-enhanced');

        var graph = null, builtWidth = -1;

        function build() {
            if (graph) { graph.destroy(); graph = null; }
            stage.textContent = '';
            builtWidth = stage.clientWidth;
            if (builtWidth > 0) {           // 0 = hidden, phones get the list instead
                graph = buildGraph(stage, groups, skills, levelNames, root.classList.contains('skills-map--page'));
                graph.focusGroup(locked);
            }
        }

        // Legend: hover or focus a discipline to light it up; click to keep it lit.
        var locked = null;
        each(root.querySelectorAll('[data-legend-group]'), function (btn) {
            var g = groupsById[btn.dataset.legendGroup];
            btn.setAttribute('aria-pressed', 'false');
            function show() { if (graph) { graph.focusGroup(g); } }
            function restore() { if (graph) { graph.focusGroup(locked); } }
            btn.addEventListener('pointerenter', show);
            btn.addEventListener('focus', show);
            btn.addEventListener('pointerleave', restore);
            btn.addEventListener('blur', restore);
            btn.addEventListener('click', function () {
                locked = locked === g ? null : g;
                each(root.querySelectorAll('[data-legend-group]'), function (b) {
                    b.setAttribute('aria-pressed', String(locked !== null && b.dataset.legendGroup === locked.id));
                });
                restore();
            });
        });

        // Rebuild when the width changes (including crossing the phone breakpoint):
        // the layout is in pixels.
        var timer = 0;
        new ResizeObserver(function () {
            clearTimeout(timer);
            timer = setTimeout(function () {
                if (stage.clientWidth !== builtWidth) { build(); }
            }, 150);
        }).observe(root);

        // Labels are measured for collisions, so wait for the web fonts.
        (document.fonts ? document.fonts.ready : Promise.resolve()).then(build);
    }

    function buildGraph(stage, groups, skills, levelNames, tall) {
        var ac = new AbortController();
        var on = { signal: ac.signal };
        var rand = seeded(SEED);

        var W = stage.clientWidth;
        var H = Math.round(tall ? clamp(W * 0.64, 560, 720) : clamp(W * 0.56, 520, 620));
        stage.style.height = H + 'px';

        var svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('class', 'skills-map__links');
        svg.setAttribute('width', W);
        svg.setAttribute('height', H);
        svg.setAttribute('aria-hidden', 'true');
        stage.appendChild(svg);

        var hubs = groups.map(function (g, i) {
            var angle = -Math.PI / 2 + i * 2 * Math.PI / groups.length;
            var el = document.createElement('div');
            el.className = 'skills-map__hub';
            el.style.setProperty('--c', g.color);
            el.setAttribute('aria-hidden', 'true');
            el.textContent = g.name;
            stage.appendChild(el);
            var hub = {
                g: g, el: el, fixed: true, w: el.offsetWidth, h: el.offsetHeight,
                x: W / 2 + Math.cos(angle) * W * 0.31,
                y: H / 2 + Math.sin(angle) * H * 0.31
            };
            el.style.transform = 'translate(' + (hub.x - hub.w / 2) + 'px,' + (hub.y - hub.h / 2) + 'px)';
            return hub;
        });

        var nodes = skills.map(function (s) {
            var el = document.createElement('button');
            el.type = 'button';
            el.className = 'skill-node' + (s.learning ? ' is-learning' : '');
            el.dataset.skillId = s.id;
            el.dataset.level = s.level;
            el.style.setProperty('--c', s.group.color);
            el.style.setProperty('--d', DOT[s.level] + 'px');
            el.setAttribute('aria-label', s.name + ', ' + s.group.name + ', ' + (levelNames[s.level] || 'level ' + s.level) +
                (s.learning ? ', currently learning' : ''));
            var dot = document.createElement('span');
            dot.className = 'skill-node__dot';
            var label = document.createElement('span');
            label.className = 'skill-node__label';
            label.textContent = s.name;
            el.appendChild(dot);
            el.appendChild(label);
            stage.appendChild(el);

            var hub = hubs[s.group.index];
            var links = [hub].concat(s.also.map(function (g) { return hubs[g.index]; })).map(function (h, i) {
                var line = document.createElementNS(SVG_NS, 'line');
                line.setAttribute('class', 'skills-map__link' + (i ? ' skills-map__link--also' : ''));
                line.style.setProperty('--c', h.g.color);
                svg.appendChild(line);
                return { hub: h, line: line, also: i > 0 };
            });
            return {
                s: s, el: el, hub: hub, links: links, w: el.offsetWidth, h: el.offsetHeight,
                x: hub.x + (rand() - 0.5) * 120, y: hub.y + (rand() - 0.5) * 120, vx: 0, vy: 0
            };
        });
        var bodies = nodes.concat(hubs);

        var mouse = null, pinned = null, raf = 0, settle = 0, baseGroup = null;

        // Hubs never move, and nor does the pinned (hovered) node.
        function separate(a, b, sx, sy) {
            var aFree = a !== pinned, bFree = !b.fixed && b !== pinned;
            if (aFree && bFree) { a.x -= sx / 2; a.y -= sy / 2; b.x += sx / 2; b.y += sy / 2; }
            else if (aFree) { a.x -= sx; a.y -= sy; }
            else if (bFree) { b.x += sx; b.y += sy; }
        }

        function tick() {
            nodes.forEach(function (n) {
                if (n === pinned) { return; }
                n.links.forEach(function (l) {
                    var dx = l.hub.x - n.x, dy = l.hub.y - n.y, d = Math.hypot(dx, dy) || 1;
                    var rest = REST[n.s.level] * (l.also ? ALSO_REST : 1);
                    var f = (l.also ? K_ALSO : K_OWN) * (d - rest);
                    n.vx += dx / d * f;
                    n.vy += dy / d * f;
                });
                if (mouse && !reduced) {
                    // Distance from the cursor to the node's box, not its centre:
                    // labels are wide, and the cursor is often on one.
                    var gap = Math.hypot(
                        Math.max(Math.abs(mouse.x - n.x) - n.w / 2, 0),
                        Math.max(Math.abs(mouse.y - n.y) - n.h / 2, 0));
                    if (gap > CURSOR_HOLD && gap < CURSOR_RADIUS) {
                        var mx = n.x - mouse.x, my = n.y - mouse.y, md = Math.hypot(mx, my) || 1;
                        var p = (1 - gap / CURSOR_RADIUS) * CURSOR_PUSH;
                        n.vx += mx / md * p;
                        n.vy += my / md * p;
                    }
                }
            });
            // Labels are wide, so collide bounding boxes rather than circles:
            // push apart along the axis of least overlap, half per tick.
            for (var i = 0; i < nodes.length; i++) {
                var a = nodes[i];
                for (var j = i + 1; j < bodies.length; j++) {
                    var b = bodies[j];
                    var dx = b.x - a.x, dy = b.y - a.y;
                    var ox = (a.w + b.w) / 2 + GAP_X - Math.abs(dx);
                    var oy = (a.h + b.h) / 2 + GAP_Y - Math.abs(dy);
                    if (ox <= 0 || oy <= 0) { continue; }
                    if (ox < oy) { separate(a, b, (dx < 0 ? -1 : 1) * ox * 0.5, 0); }
                    else { separate(a, b, 0, (dy < 0 ? -1 : 1) * oy * 0.5); }
                }
            }
            nodes.forEach(function (n) {
                if (n === pinned) { n.vx = n.vy = 0; return; }
                n.vx *= DAMPING;
                n.vy *= DAMPING;
                n.x = clamp(n.x + n.vx, n.w / 2 + EDGE, W - n.w / 2 - EDGE);
                n.y = clamp(n.y + n.vy, n.h / 2 + EDGE, H - n.h / 2 - EDGE);
            });
        }

        function draw() {
            nodes.forEach(function (n) {
                var flip = n.x < n.hub.x;           // label points away from its hub
                n.el.classList.toggle('is-flipped', flip);
                n.el.style.transform = 'translate(' + (n.x - n.w / 2).toFixed(1) + 'px,' + (n.y - n.h / 2).toFixed(1) + 'px)';
                var d = DOT[n.s.level];
                var dotX = (flip ? n.x + n.w / 2 - d / 2 - 2 : n.x - n.w / 2 + d / 2 + 2).toFixed(1);
                n.links.forEach(function (l) {
                    l.line.setAttribute('x1', dotX);
                    l.line.setAttribute('y1', n.y.toFixed(1));
                    l.line.setAttribute('x2', l.hub.x.toFixed(1));
                    l.line.setAttribute('y2', l.hub.y.toFixed(1));
                });
            });
        }

        for (var k = 0; k < SETTLE_TICKS; k++) { tick(); }
        draw();

        function loop() {
            tick();
            draw();
            raf = (mouse || --settle > 0) ? requestAnimationFrame(loop) : 0;
        }
        function wake() { if (!raf && !reduced) { raf = requestAnimationFrame(loop); } }

        // node:  that node, its links and the hubs it links to.
        // group: every skill that counts towards it (own or "also") and the
        //        links into its hub.
        function highlight(group, node) {
            var any = !!(group || node);
            nodes.forEach(function (n) {
                var lit = !any || (node ? n === node : n.s.group === group || n.s.also.indexOf(group) >= 0);
                n.el.classList.toggle('is-dim', !lit);
                n.links.forEach(function (l) {
                    var hot = node ? n === node : !!group && l.hub.g === group;
                    l.line.classList.toggle('is-dim', any && !hot);
                    l.line.classList.toggle('is-hot', hot);
                });
            });
            hubs.forEach(function (h) {
                var lit = !any || (node ? node.links.some(function (l) { return l.hub === h; }) : h.g === group);
                h.el.classList.toggle('is-dim', !lit);
            });
        }
        function rest() { highlight(baseGroup, null); }

        stage.addEventListener('pointermove', function (e) {
            var r = stage.getBoundingClientRect();
            mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
            wake();
        }, on);
        stage.addEventListener('pointerleave', function () {
            mouse = null;
            settle = AFTER_LEAVE_FRAMES;
            wake();
        }, on);

        nodes.forEach(function (n) {
            n.el.addEventListener('pointerenter', function () { pinned = n; highlight(null, n); }, on);
            n.el.addEventListener('pointerleave', function () { pinned = null; rest(); }, on);
            n.el.addEventListener('focus', function () {
                if (n.el.matches(':focus-visible')) { highlight(null, n); }
            }, on);
            n.el.addEventListener('blur', rest, on);
        });
        hubs.forEach(function (h) {
            h.el.addEventListener('pointerenter', function () { highlight(h.g, null); }, on);
            h.el.addEventListener('pointerleave', rest, on);
        });

        return {
            focusGroup: function (g) { baseGroup = g; rest(); },
            destroy: function () { cancelAnimationFrame(raf); ac.abort(); }
        };
    }

    /* ======================================================================
       Matrix: light the row and column of the skill under the cursor (or
       the whole row / column when its header is hovered).
       ====================================================================== */
    function initMatrix(table) {
        var rows = table.tBodies[0].rows;
        var cells = table.querySelectorAll('th[data-level], td[data-level]');

        function light(row, level) {
            table.classList.toggle('is-lit', !!(row || level));
            each(rows, function (r) { r.classList.toggle('is-lit', r === row); });
            each(cells, function (c) { c.classList.toggle('is-lit', !!level && c.dataset.level === level); });
        }
        function target(el) {
            var chip = el.closest('[data-skill-id]');
            if (chip) { return [chip.closest('tr'), chip.dataset.level]; }
            var col = el.closest('thead th[data-level]');
            if (col) { return [null, col.dataset.level]; }
            var rowHead = el.closest('tbody th');
            if (rowHead) { return [rowHead.parentElement, null]; }
            return [null, null];
        }

        table.addEventListener('pointerover', function (e) { light.apply(null, target(e.target)); });
        table.addEventListener('pointerleave', function () { light(null, null); });
        table.addEventListener('focusin', function (e) {
            if (e.target.matches(':focus-visible')) { light.apply(null, target(e.target)); }
        });
        table.addEventListener('focusout', function () { light(null, null); });
    }

    /* ======================================================================
       Pop-up: native <dialog> as a modal, so focus is trapped, Escape closes
       it and the page behind is inert. Clicking the blurred backdrop closes
       it too, and focus goes back to the skill that opened it.
       ====================================================================== */
    function initDialog() {
        var dialog = document.querySelector('[data-skill-dialog]');
        if (!dialog || typeof dialog.showModal !== 'function') { return; }
        var body = dialog.querySelector('[data-skill-dialog-body]');
        var opener = null;

        document.addEventListener('click', function (e) {
            var btn = e.target.closest('[data-skill-id]');
            if (!btn || dialog.contains(btn)) { return; }
            var tpl = document.querySelector('template[data-skill-detail="' + btn.dataset.skillId + '"]');
            if (!tpl) { return; }
            body.replaceChildren(tpl.content.cloneNode(true));
            opener = btn;
            dialog.showModal();
        });

        dialog.addEventListener('click', function (e) {
            // The panel fills the dialog box, so a click on the dialog itself
            // can only have landed on the backdrop.
            if (e.target === dialog || e.target.closest('[data-skill-dialog-close]')) { dialog.close(); }
        });

        dialog.addEventListener('close', function () {
            if (opener && opener.isConnected) { opener.focus({ preventScroll: true }); }
            opener = null;
        });
    }

    each(document.querySelectorAll('[data-skills-map]'), initMap);
    each(document.querySelectorAll('[data-skills-matrix]'), initMatrix);
    initDialog();
}());
