import 'dart:core';
class Greeter {
  String greet(String name) { return helper(name); }
}
String run() { return Greeter().greet('x'); }
