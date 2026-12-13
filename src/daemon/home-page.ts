/**
 * Self-contained animated ASCII scene served at GET /.
 *
 * Purely decorative: no network requests, no token, nothing about the node.
 * The script avoids backslashes and backticks in its source so the template
 * literal below passes it through unchanged; art uses "%" for a backslash.
 */
export const HOME_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>sea</title>
<style>
  html, body {
    margin: 0;
    height: 100%;
    background: #000000;
    overflow: hidden;
  }
  pre {
    margin: 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace;
    font-size: 14px;
    line-height: 1.15;
    color: #4a4a4a;
    white-space: pre;
  }
  #probe { position: absolute; visibility: hidden; }
  .k { color: #3a3a3a; }
  .s { color: #ffffff; }
  .y { color: #ffe9a8; }
  .c { color: #8fe3ff; }
  .w { color: #1f5f8b; }
  .d { color: #123a57; }
  .b { color: #e8e8e8; }
  .h { color: #c08850; }
  .o { color: #ff7ad9; }
  .f { color: #ffaf5f; }
  .u { color: #bfefff; }
  .g { color: #5fd75f; }
  .a { color: #a08a5a; }
</style>
</head>
<body>
<pre id="probe">MMMMMMMMMM</pre>
<pre id="scene" aria-label="Animated ASCII scene of a sailboat on a night sea, with an octopus, fish and seaweed below"></pre>
<script>
(function () {
  var BS = String.fromCharCode(92);
  var scene = document.getElementById("scene");
  var probe = document.getElementById("probe");
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function art(lines) {
    return lines.map(function (line) { return line.split("%").join(BS); });
  }

  var MOON = art([" .--. ", "(    )", " '--' "]);
  var BOAT = art(["    |%    ", "    | %   ", "    |__%  ", " ___|_____", " %_______/"]);
  var OCTO = [
    art(["  .-^-.  ", " ( o o ) ", "  )   (  ", " /|/|%|% "]),
    art(["  .-^-.  ", " ( - o ) ", "  )   (  ", " %|%|/|/ "])
  ];
  var FISH_R = ["><>", "><((('>", "><))>"];
  var FISH_L = ["<><", "<')))><", "<((><"];

  var W = 0, H = 0, grid = [], tint = [], stars = [], fish = [], weeds = [], bubbles = [];

  function rand(seed) {
    var x = Math.sin(seed * 9301 + 49297) * 233280;
    return x - Math.floor(x);
  }

  function layout() {
    var cw = probe.getBoundingClientRect().width / 10 || 8;
    var ch = probe.getBoundingClientRect().height || 16;
    W = Math.max(40, Math.floor(window.innerWidth / cw));
    H = Math.max(20, Math.floor(window.innerHeight / ch));
    stars = [];
    for (var i = 0; i < Math.floor(W * H / 90); i++) {
      stars.push({ x: Math.floor(rand(i) * W), y: Math.floor(rand(i + 500) * horizon() - 1), p: rand(i + 900) * 6 });
    }
    fish = [];
    for (var j = 0; j < Math.max(3, Math.floor(W / 25)); j++) {
      var right = rand(j + 77) > 0.5;
      fish.push({
        right: right,
        kind: Math.floor(rand(j + 33) * 3),
        speed: 3 + rand(j + 11) * 7,
        off: rand(j + 99) * (W + 20),
        y: horizon() + 3 + Math.floor(rand(j + 55) * Math.max(1, H - horizon() - 7))
      });
    }
    weeds = [];
    for (var k = 0; k < Math.floor(W / 7); k++) {
      weeds.push({ x: Math.floor(rand(k + 300) * W), h: 2 + Math.floor(rand(k + 400) * 4) });
    }
    bubbles = [];
  }

  function horizon() { return Math.floor(H * 0.38); }

  function put(x, y, s, cls) {
    if (y < 0 || y >= H) return;
    for (var i = 0; i < s.length; i++) {
      var cx = x + i;
      if (cx < 0 || cx >= W || s[i] === " ") continue;
      grid[y][cx] = s[i];
      tint[y][cx] = cls;
    }
  }

  function surface(x, t) {
    return horizon() + Math.round(Math.sin(x * 0.16 + t * 1.6) * 0.9 + Math.sin(x * 0.05 - t * 0.7) * 0.8);
  }

  function frame(t) {
    var x, y, i;
    grid = []; tint = [];
    for (y = 0; y < H; y++) {
      grid.push(new Array(W).fill(" "));
      tint.push(new Array(W).fill("k"));
    }

    // Sky. The corner shows the host name from the address bar.
    put(2, 1, location.hostname, "k");
    for (i = 0; i < stars.length; i++) {
      var st = stars[i];
      var phase = Math.sin(t * 1.3 + st.p);
      put(st.x, st.y, phase > 0.85 ? "*" : phase > 0.2 ? "+" : ".", phase > 0.2 ? "s" : "k");
    }
    var mx = W - 14;
    for (i = 0; i < MOON.length; i++) put(mx, 2 + i, MOON[i], "y");

    // Water.
    var hz = horizon();
    for (x = 0; x < W; x++) {
      var sy = surface(x, t);
      var slope = surface(x + 1, t) - surface(x - 1, t);
      put(x, sy, slope < 0 ? "/" : slope > 0 ? BS : (Math.sin(x * 0.9 + t * 3) > 0 ? "~" : "-"), "c");
      for (y = sy + 1; y < H; y++) {
        var n = Math.sin(x * 0.37 + y * 1.7 + t * 0.9) + Math.sin(x * 0.11 - y * 0.6 - t * 0.5);
        if (n > 1.55) put(x, y, "~", y < hz + 4 ? "w" : "d");
        else if (n > 1.35) put(x, y, "-", "d");
      }
    }

    // Moon reflection.
    for (y = hz + 2; y < Math.min(H - 3, hz + 8); y++) {
      if (Math.sin(t * 4 + y * 2.3) > 0.2) put(mx + 1 + Math.round(Math.sin(t * 2 + y) * 1.5), y, "=", "y");
    }

    // Boat, riding the waves left to right.
    var span = W + 24;
    var bx = Math.floor((t * 2.2) % span) - 12;
    var by = surface(bx + 5, t) - BOAT.length + 1;
    for (i = 0; i < BOAT.length; i++) put(bx, by + i, BOAT[i], i < 3 ? "b" : "h");

    // Seabed and seaweed.
    for (x = 0; x < W; x++) {
      put(x, H - 1, rand(x + 1234) > 0.7 ? "," : rand(x + 4321) > 0.5 ? "." : "_", "a");
    }
    for (i = 0; i < weeds.length; i++) {
      var wd = weeds[i];
      for (var hgt = 1; hgt <= wd.h; hgt++) {
        var lean = Math.round(Math.sin(t * 1.2 + wd.x * 0.3 + hgt * 0.5) * (hgt / 3));
        put(wd.x + lean, H - 1 - hgt, (hgt + Math.floor(t * 2)) % 2 ? "(" : ")", "g");
      }
    }

    // Fish.
    for (i = 0; i < fish.length; i++) {
      var fs = fish[i];
      var shape = fs.right ? FISH_R[fs.kind] : FISH_L[fs.kind];
      var travel = (fs.off + t * fs.speed) % (W + shape.length + 10);
      var fx = fs.right ? Math.floor(travel) - shape.length : Math.floor(W - travel);
      put(fx, fs.y + Math.round(Math.sin(t * 2 + i) * 0.6), shape, "f");
    }

    // Octopus, bobbing near the bottom and blowing bubbles.
    var ox = Math.floor(W * 0.3 + Math.sin(t * 0.25) * W * 0.12);
    var oy = H - 6 + Math.round(Math.sin(t * 1.1) * 1.2) - 1;
    var body = OCTO[Math.floor(t * 2.5) % 2];
    for (i = 0; i < body.length; i++) put(ox, oy + i, body[i], "o");
    if (Math.random() < 0.12) bubbles.push({ x: ox + 4, y: oy - 1, born: t });
    var kept = [];
    for (i = 0; i < bubbles.length; i++) {
      var bb = bubbles[i];
      var by2 = Math.round(bb.y - (t - bb.born) * 3.5);
      var bx2 = bb.x + Math.round(Math.sin((t - bb.born) * 3) * 1.2);
      if (by2 <= surface(bx2, t)) continue;
      put(bx2, by2, by2 > oy - 4 ? "." : by2 > hz + 4 ? "o" : "O", "u");
      kept.push(bb);
    }
    bubbles = kept;

    render();
  }

  function esc(c) {
    return c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : c;
  }

  function render() {
    var out = [];
    for (var y = 0; y < H; y++) {
      var row = grid[y], tr = tint[y], cls = tr[0], run = "";
      var line = "";
      for (var x = 0; x < W; x++) {
        if (tr[x] !== cls) {
          line += '<span class="' + cls + '">' + run + "</span>";
          cls = tr[x];
          run = "";
        }
        run += esc(row[x]);
      }
      line += '<span class="' + cls + '">' + run + "</span>";
      out.push(line);
    }
    scene.innerHTML = out.join(String.fromCharCode(10));
  }

  layout();
  window.addEventListener("resize", layout);
  var start = performance.now();
  if (reduce) {
    frame(3);
    return;
  }
  var last = 0;
  function tick(now) {
    if (now - last >= 80) {
      last = now;
      frame((now - start) / 1000);
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})();
</script>
</body>
</html>
`;
