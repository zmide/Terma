"""Run the pinned Xlib host generator without shell redirection or target execution."""
import pathlib
import subprocess
import sys

binary, directory, destination = sys.argv[1:]
result = subprocess.run(
    [binary, "keysymdef.h", "XF86keysym.h", "Sunkeysym.h", "DECkeysym.h", "HPkeysym.h"],
    cwd=directory, check=True, stdout=subprocess.PIPE)
pathlib.Path(destination).write_bytes(result.stdout)
