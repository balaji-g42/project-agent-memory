import pkg.mod as m
from pkg import mod
import pkg.mod

def via_ns():
    m.util()
    mod.util()

def via_dotted():
    pkg.mod.util()
