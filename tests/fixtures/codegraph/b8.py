from urllib.parse import quote
from pkg.moved import util


def in_repo():
    util()


def outer():
    def helper():
        pass
    helper()


def helper():
    pass


def action():
    pass


def other(action):
    action()
    quote("x")
    helper()
