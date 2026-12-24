import Foundation
class Greeter {
  func greet(name: String) -> String { return helper(name) }
}
func run() -> String { return Greeter().greet(name: "x") }
