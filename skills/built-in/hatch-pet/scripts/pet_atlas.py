"""Pack and inspect Cognia v2 sprite pets offline with Python 3.9+ and Pillow."""

import argparse
import base64
import hashlib
import html
import json
import re
import sys
import tempfile
from io import BytesIO
from pathlib import Path

try:
    from PIL import Image
except ImportError:
    sys.exit(
        "Pillow is required. Run this helper in a Python environment with Pillow installed."
    )

WIDTH, HEIGHT = 192, 208
SIZE = (8 * WIDTH, 11 * HEIGHT)
# Milliseconds per visible cell, in the order used by sprite-v2-skin.tsx.
TIMES = [
    [280, 110, 110, 140, 140, 320],
    [120] * 7 + [220],
    [120] * 7 + [220],
    [140] * 3 + [280],
    [140] * 4 + [280],
    [140] * 7 + [240],
    [150] * 5 + [260],
    [120] * 5 + [220],
    [150] * 5 + [280],
]
COUNTS = [len(row) for row in TIMES] + [8, 8]


def validate_manifest(data):
    if not isinstance(data, dict):
        raise TypeError("pet.json must contain an object")
    slug = data.get("id")
    if (
        not isinstance(slug, str)
        or len(slug) > 64
        or not re.fullmatch(r"[a-z0-9]+(?:[-_][a-z0-9]+)*", slug)
    ):
        raise ValueError("id must be a lowercase slug of up to 64 characters")
    for key, limit in (("displayName", 100), ("description", 500)):
        text = data.get(key)
        # Match the JavaScript string lengths used by the importer.
        if (
            not isinstance(text, str)
            or not text.strip()
            or len(text.encode("utf-16-le")) > limit * 2
        ):
            raise ValueError(f"{key} must be nonblank and at most {limit} UTF-16 units")
    if data.get("spriteVersionNumber") != 2:
        raise ValueError("spriteVersionNumber must be 2")
    if data.get("spritesheetPath") not in ("spritesheet.webp", "spritesheet.png"):
        raise ValueError("spritesheetPath must be spritesheet.webp or spritesheet.png")


def read_file(path, limit):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Expected a regular file at {path}")
    with path.open("rb") as source:
        content = source.read(limit + 1)
    if not 0 < len(content) <= limit:
        raise ValueError(f"{path} must be nonempty and at most {limit} bytes")
    return content


def decode(path, content, size):
    expected = path.suffix[1:].upper()
    try:
        with Image.open(BytesIO(content), formats=[expected]) as image:
            if image.size != size or getattr(image, "is_animated", False):
                raise ValueError(
                    f"expected a single {size[0]}×{size[1]} {expected} image"
                )
            return image.convert("RGBA")
    except (ValueError, OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise ValueError(f"{path}: cannot decode {expected} ({exc})") from exc


def cells():
    for row, count in enumerate(COUNTS):
        for col in range(count):
            x, y = col * WIDTH, row * HEIGHT
            yield row, f"r{row:02}c{col:02}.png", (x, y, x + WIDTH, y + HEIGHT)


def inspect_atlas(atlas):
    signatures = [set() for _ in TIMES]
    silhouettes = [set() for _ in TIMES]
    gazes = {}
    cropped = []
    for row, name, box in cells():
        frame = atlas.crop(box)
        alpha = frame.getchannel("A")
        low, high = alpha.getextrema()
        if not high:
            raise ValueError(f"{name}: empty frame")
        if low:
            raise ValueError(f"{name}: missing transparent background")
        mask = alpha.point(lambda a: 255 if a >= 128 else 0)
        bounds = mask.getbbox()
        if bounds and (0 in bounds[:2] or bounds[2] == WIDTH or bounds[3] == HEIGHT):
            cropped.append(name)
        # Ignore RGB noise hidden by transparent pixels.
        signature = hashlib.sha256(frame.convert("RGBa").tobytes()).digest()
        if row < len(TIMES):
            signatures[row].add(signature)
            silhouettes[row].add(hashlib.sha256(mask.tobytes()).digest())
        elif signature in gazes:
            raise ValueError(f"{name}: duplicate gaze frame of {gazes[signature]}")
        else:
            gazes[signature] = name
    for row, frames in enumerate(signatures):
        if len(frames) < 2:
            raise ValueError(f"Motion row {row} is static. Draw distinct poses.")
    # A blink can carry idle. For the other actions, flag color-only changes
    # for review, without rejecting a deliberately fixed outer shape.
    still = [str(row) for row in range(1, len(TIMES)) if len(silhouettes[row]) == 1]
    if still:
        print(
            "Warning: unchanged silhouette in rows "
            + ", ".join(still)
            + ". Check body movement and follow-through.",
            file=sys.stderr,
        )
    if cropped:
        print(
            "Warning: inspect possible edge clipping in " + ", ".join(cropped),
            file=sys.stderr,
        )


def check(folder):
    data = json.loads(read_file(folder / "pet.json", 64 * 1024).decode("utf-8"))
    validate_manifest(data)
    path = folder / data["spritesheetPath"]
    content = read_file(path, 25 * 1024 * 1024)
    inspect_atlas(decode(path, content, SIZE))
    return path, content, data["displayName"]


def pack(args):
    folder = args.out
    if folder.exists() or folder.is_symlink():
        raise FileExistsError(f"Output already exists: {folder}")
    data = {
        "id": args.id,
        "displayName": args.name,
        "description": args.description,
        "spriteVersionNumber": 2,
        "spritesheetPath": f"spritesheet.{args.format}",
    }
    validate_manifest(data)
    atlas = Image.new("RGBA", SIZE)
    for _, name, box in cells():
        path = args.frames / name
        atlas.paste(
            decode(path, read_file(path, 25 * 1024 * 1024), (WIDTH, HEIGHT)), box
        )
    # Reopen the actual encoded pair and run QA before publishing the directory.
    folder.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder.parent) as tmp:
        stage = Path(tmp) / "pet"
        stage.mkdir()
        (stage / "pet.json").write_text(
            json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        atlas.save(stage / data["spritesheetPath"], lossless=True)
        check(stage)
        if folder.exists() or folder.is_symlink():
            raise FileExistsError(f"Output already exists: {folder}")
        stage.rename(folder)
    for name in ("pet.json", data["spritesheetPath"]):
        print((folder / name).resolve())


def preview(target, path, content, display_name):
    if target.suffix.lower() != ".html":
        raise ValueError("Preview path must end in .html")
    # Keep all manifest data out of scripts. Escape the name as HTML text.
    uri = (
        "data:image/"
        + path.suffix[1:]
        + ";base64,"
        + base64.b64encode(content).decode("ascii")
    )
    with target.open("x", encoding="utf-8") as dest:
        dest.write(
            PREVIEW.replace("@times@", json.dumps(TIMES))
            .replace("@image@", uri)
            .replace("@name@", html.escape(display_name))
        )


PREVIEW = """<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Cognia · @name@</title>
<style>
:root{color-scheme:dark;--ink:#eef3ff;--muted:#a6b2c8;--mint:#82f5ce;--edge:#324055}
*{box-sizing:border-box}
body{margin:0;background:#0c111c;color:var(--ink);font:15px/1.45 system-ui,sans-serif}
main{max-width:900px;padding:clamp(16px,4vw,40px);margin:auto}
header,nav,footer,aside{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header{color:var(--mint);letter-spacing:.13em;font:600 12px ui-monospace,monospace}
header span{margin-left:auto;color:var(--muted)}
h1{margin:16px 0 22px;line-height:1.15;letter-spacing:-.035em;font-size:clamp(28px,5vw,42px);overflow-wrap:anywhere}
section{display:grid;grid-template-columns:1fr 1fr;border-radius:20px;overflow:hidden;border:1px solid var(--edge)}
figure{margin:0;background:#f6f8ff;color:#485573;display:flex;align-items:center;justify-content:center;gap:5%;padding:40px 12px 20px;position:relative}
figure+figure{background:#1a2539;color:#acbad0}
figcaption,output,small{font:12px/1.4 ui-monospace,monospace;letter-spacing:.04em}
figcaption{position:absolute;left:18px;top:15px}
canvas{display:block;max-width:100%;height:auto}
figure canvas{max-width:64%;touch-action:pan-y}
figure canvas:last-child{max-width:30%}
nav{margin:22px 0}
button,select{font:inherit;font-weight:550;cursor:pointer;border:1px solid var(--edge);border-radius:10px;padding:10px 16px;color:var(--ink);background:#192333}
button:hover,select:hover{border-color:var(--mint)}
:focus-visible{outline:3px solid var(--mint);outline-offset:3px}
#play{background:var(--mint);color:#0c2431;min-width:88px}
output{margin-left:auto;color:var(--mint)}
aside{display:grid;grid-template-columns:repeat(var(--columns),minmax(0,1fr));gap:6px}
aside button{padding:4px;min-width:0;color:var(--muted)}
aside canvas{margin:auto}
aside button[aria-pressed=true]{background:#19383d;border-color:var(--mint);color:var(--mint)}
footer{margin-top:20px;color:var(--muted);font-size:14px}
@media(max-width:680px){
 figure{flex-direction:column;gap:14px;padding:38px 6px 12px}
 figure canvas{max-width:100%}
 figure canvas:last-child{max-width:65%}
 aside{grid-template-columns:repeat(var(--mobile),minmax(0,1fr))}
 figcaption{font-size:10px;left:10px;top:12px}
 nav{gap:6px;margin:14px 0}
 nav>*{flex:auto}
 button,select{padding:10px}
 small{font-size:11px;letter-spacing:0}
 output{text-align:right}
}
</style>
<main>
<header><svg aria-hidden="true" width="27" height="27" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2.5">
<path d="M24 8A12 12 0 1 0 24 20M20 11A6.5 6.5 0 1 0 20 17"/><circle cx="23" cy="14" r="1.2"/></svg>
COGNIA <span>V2 / 1536 × 2288</span></header>
<h1>@name@</h1>
<section>
<figure><figcaption></figcaption><canvas width="192" height="208"></canvas><canvas width="89" height="96"></canvas></figure>
<figure><figcaption></figcaption><canvas width="192" height="208"></canvas><canvas width="89" height="96"></canvas></figure>
</section>
<nav>
<select id="action"></select><button id="play"></button><button id="step"></button>
<select id="speed"><option>0.25×</option><option>0.5×</option><option selected>1×</option></select>
<output aria-live="off"></output>
</nav>
<aside></aside>
<footer></footer>
</main>
<script>
const $=selector=>document.querySelector(selector)
const zh=(new URLSearchParams(location.search).get("lang")||navigator.language).startsWith("zh")
const t=(en,cn)=>zh?cn:en
document.documentElement.lang=t("en","zh-CN")
const image=new Image(), times=@times@, views=document.querySelectorAll("figure canvas")
const action=$("#action"), speed=$("#speed"), play=$("#play"), strip=$("aside"), step=$("#step")
const motion=matchMedia("(prefers-reduced-motion: reduce)")
let frame=0,timer,playing=!motion.matches,center=false
const actions=t(["Idle","Run right","Run left","Wave","Jump","Setback","Waiting","Working","Review","Gaze"],
                ["待机","向右跑","向左跑","挥手","跳跃","失落","等待","工作","审阅","视线跟随"])
for(const name of actions)action.add(new Option(name))
action.setAttribute("aria-label",t("Action","动作"))
speed.setAttribute("aria-label",t("Speed","播放速度"))
step.textContent=t("Step","下一帧")
document.querySelectorAll("figcaption").forEach((label,i)=>{
  label.textContent=(i?t("DARK","深色"):t("LIGHT","浅色"))+"  /  208 + 96 px"
})
function paint(view,row,col){
  const ctx=view.getContext("2d")
  ctx.clearRect(0,0,view.width,view.height)
  ctx.drawImage(image,col*192,row*208,192,208,0,0,view.width,view.height)
}
function draw(){
  clearTimeout(timer)
  play.textContent=playing?t("Pause","暂停"):t("Play","播放")
  if(!image.naturalWidth)return
  const index=action.selectedIndex, delay=times[index]?.[frame]??350
  const row=center?0:index+Math.floor(frame/8), col=center?0:frame%8
  for(const view of views)paint(view,row,col)
  for(const [i,button] of Array.from(strip.children).entries())
    button.setAttribute("aria-pressed",String(!center&&i===frame))
  $("output").textContent="r"+String(row).padStart(2,"0")+"c0"+col+"  /  "+
    (center?actions[0]:index===9?frame*22.5+"°":delay+" ms")
  if(playing&&!document.hidden)timer=setTimeout(next,delay/parseFloat(speed.value))
}
function seek(i){
  center=false
  frame=i
  draw()
}
function next(){seek((frame+1)%(times[action.selectedIndex]?.length||16))}
function setup(){
  const index=action.selectedIndex
  strip.replaceChildren()
  const count=times[index]?.length||16
  strip.style.setProperty("--columns",Math.min(8,count))
  strip.style.setProperty("--mobile",count===16?4:count>4?Math.ceil(count/2):count)
  for(let i=0;i<count;i++){
    const button=document.createElement("button"), canvas=document.createElement("canvas")
    canvas.width=72
    canvas.height=78
    paint(canvas,index+Math.floor(i/8),i%8)
    const label=document.createElement("small")
    label.textContent=index===9?i*22.5+"°":times[index][i]+" ms"
    button.setAttribute("aria-label",actions[index]+" "+(i+1)+" / "+label.textContent)
    button.append(canvas,label)
    button.onclick=()=>{playing=false;seek(i)}
    strip.append(button)
  }
  $("footer").textContent=index===9
    ?t("Move over a pet to steer its gaze. Return to the center for the neutral pose.","在角色周围移动指针，检查视线方向。回到中心可查看待机姿势。")
    :t("Select a frame to pause. Check foot contact, moving details and the last-to-first transition.","点选缩略图暂停，检查脚底接触、配饰跟随和首尾帧衔接。")
  seek(0)
}
play.onclick=()=>{playing=!playing;center=false;draw()}
step.onclick=()=>{playing=false;next()}
speed.onchange=draw
action.onchange=setup
document.addEventListener("visibilitychange",draw)
motion.onchange=()=>{if(motion.matches)playing=false;draw()}
for(const view of views)view.onpointermove=e=>{
  if(action.selectedIndex!==9)return
  const box=view.getBoundingClientRect(),x=e.clientX-box.left-box.width/2,y=e.clientY-box.top-box.height/2
  const resting=Math.hypot(x,y)<box.height*.1
  const direction=resting?0:(Math.round(Math.atan2(x,-y)*8/Math.PI)+16)%16
  if(!playing&&center===resting&&frame===direction)return
  playing=false
  center=resting
  frame=direction
  draw()
}
image.onload=setup
image.src="@image@"
</script></html>"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    build = commands.add_parser(
        "pack", help="Combine 73 r00c00.png … r10c07.png frames"
    )
    build.add_argument("frames", type=Path)
    build.add_argument("out", type=Path, help="New output directory")
    for option in ("id", "name", "description"):
        build.add_argument("--" + option, required=True)
    build.add_argument("--format", choices=("webp", "png"), default="webp")
    verify = commands.add_parser("check", help="Validate an existing v2 package")
    verify.add_argument("out", type=Path)
    verify.add_argument(
        "--preview", type=Path, help="Write a new offline .html preview"
    )
    args = parser.parse_args()
    try:
        if args.command == "pack":
            pack(args)
        else:
            path, content, name = check(args.out)
            if args.preview:
                preview(args.preview, path, content, name)
            print(
                "OK: v2 atlas, 57 motion cells and 16 gaze cells. Review the artwork visually."
            )
    except (OSError, ValueError, TypeError, KeyError, RecursionError) as exc:
        parser.exit(1, f"Error: {exc}\n")


if __name__ == "__main__":
    main()
