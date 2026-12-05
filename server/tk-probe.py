# Build a tkinter app's window without entering its event loop, then describe
# every widget with the geometry Tk actually gave it. The app is imported as a
# module, so it lays itself out exactly as it would when started normally.
import importlib.util
import json
import os
import sys
import traceback

path = sys.argv[1]
out_file = sys.argv[2]

widgets = []
errors = []
title = ""


def describe(widget, depth=0, origin_x=0, origin_y=0):
    try:
        x = int(widget.winfo_x())
        y = int(widget.winfo_y())
        info = {
            "cls": widget.winfo_class(),
            "name": str(widget),
            "depth": depth,
            "x": x,
            "y": y,
            # Child geometry is relative to its parent; the viewer needs one
            # coordinate space, so carry the parent's offset down.
            "ax": origin_x + x,
            "ay": origin_y + y,
            "w": int(widget.winfo_width()),
            "h": int(widget.winfo_height()),
        }
        try:
            if "text" in widget.keys():
                info["text"] = str(widget.cget("text"))[:120]
        except Exception:
            pass
        try:
            if "command" in widget.keys():
                info["command"] = str(widget.cget("command"))
        except Exception:
            pass
        widgets.append(info)
        for child in widget.winfo_children():
            describe(child, depth + 1, info["ax"], info["ay"])
    except Exception as exc:  # a destroyed or odd widget must not stop the walk
        errors.append(f"{type(exc).__name__}: {exc}")


def main():
    global title
    try:
        import tkinter
    except Exception as exc:
        return {"ok": False, "error": f"tkinter is not available: {exc}"}

    # The app calls root.mainloop() at import time. Replace it so the script
    # returns to us with the window built and laid out.
    try:
        tkinter.Misc.mainloop = lambda self, *a, **k: None
    except Exception:
        pass

    spec = importlib.util.spec_from_file_location("sightline_preview_app", path)
    module = importlib.util.module_from_spec(spec)
    sys.modules["sightline_preview_app"] = module
    previous_cwd = os.getcwd()
    os.chdir(os.path.dirname(os.path.abspath(path)) or previous_cwd)
    try:
        spec.loader.exec_module(module)
    except SystemExit:
        pass
    except Exception:
        errors.append(traceback.format_exc(limit=3))
    finally:
        os.chdir(previous_cwd)

    root = getattr(tkinter, "_default_root", None)
    if root is None:
        return {"ok": False, "error": "no Tk root was created", "errors": errors}

    try:
        root.update_idletasks()
        root.update()
    except Exception as exc:
        errors.append(f"update failed: {exc}")
    try:
        title = str(root.title())
    except Exception:
        pass
    describe(root)

    try:
        root.destroy()
    except Exception:
        pass

    return {
        "ok": True,
        "title": title,
        "widgets": widgets,
        "errors": errors,
        "tk": str(tkinter.TkVersion),
        "python": sys.version.split()[0],
    }


result = main()
with open(out_file, "w", encoding="utf-8") as handle:
    json.dump(result, handle)
