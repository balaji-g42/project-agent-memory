class Base:
    def __init__(self, d):
        pass

    def shared(self):
        pass

    def over(self):
        pass


class Child(Base):
    def __init__(self, d):
        super().__init__(d)

    def over(self):
        self.shared()
        super().over()


def use(c: Child):
    c.shared()
