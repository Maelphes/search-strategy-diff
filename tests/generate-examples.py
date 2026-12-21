"""Regenerate examples/*.txt from the EXAMPLES array in script.js (needs: pip install quickjs)."""
import quickjs, pathlib, json
root = pathlib.Path(__file__).resolve().parent.parent
ctx = quickjs.Context()
ctx.eval("var __core=(function(){var module={exports:{}};" + (root / "script.js").read_text() + "\nreturn module.exports;})();")
data = json.loads(ctx.eval("JSON.stringify(__core.EXAMPLES)"))
(root / "examples").mkdir(exist_ok=True)
for i, ex in enumerate(data, 1):
    slug = ex["id"]
    for side in ("original", "revised"):
        text = ex[side]
        if not text.endswith("\n"): text += "\n"
        with open(root / "examples" / f"{i:02d}-{slug}-{side}.txt", "w", newline="") as f:
            f.write(text)
print(len(data), "examples written")
