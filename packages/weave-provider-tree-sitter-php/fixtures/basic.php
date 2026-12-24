<?php
namespace Demo;
use Foo\Bar;
class Greeter {
  public function greet($name) { return helper($name); }
}
function run() { return (new Greeter())->greet('x'); }
