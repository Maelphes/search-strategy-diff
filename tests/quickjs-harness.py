"""Run tests/run-tests.js with QuickJS (for machines without Node). pip install quickjs"""
import quickjs, pathlib
root = pathlib.Path(__file__).resolve().parent.parent
ctx = quickjs.Context()
ctx.add_callable("print", lambda *a: print(*a))
ctx.eval("var console={log:function(){print(Array.prototype.join.call(arguments,' '))}};")
ctx.eval("var __core=(function(){var module={exports:{}};" + (root / "script.js").read_text() + "\nreturn module.exports;})();")
ctx.eval("(function(){" + (root / "tests" / "run-tests.js").read_text() + "\n})();")
