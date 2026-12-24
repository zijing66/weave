require 'json'
class Greeter
  def greet(name)
    helper(name)
  end
end
module Util
  def self.helper(x)
    x
  end
end
def run
  Greeter.new.greet('x')
end
