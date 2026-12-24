package demo
import foo.Bar
class Greeter {
  fun greet(name: String): String { return helper(name) }
}
fun run(): String { return Greeter().greet("x") }
