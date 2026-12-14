class H:
    def hover(self):
        pass
    def find(self):
        pass
    def fill(self, element):
        element.hover()
        self._store.find()
        self.hover()
        sys.stdout.util()

class Store:
    def find(self):
        pass

class Healer:
    def __init__(self, store: Store):
        self._store = store
        self._made = Store()
    def by_param(self):
        self._store.find()
    def by_ctor(self):
        self._made.find()
    def by_local(self):
        s = Store()
        s.find()

def make_store() -> Store:
    return Store()

def by_ret():
    make_store().find()
    t = make_store()
    t.find()

def by_ctx(context):
    context.store = Store()
    context.store.find()
