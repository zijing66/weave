from .util import helper

class Greeter:
    def greet(self, name):
        return helper(name)

def run():
    return Greeter().greet("x")
