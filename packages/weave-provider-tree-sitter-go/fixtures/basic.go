package main

import "fmt"

type Greeter struct { Name string }

func (g *Greeter) Greet() string { return fmt.Sprint(g.Name) }

func Run() string { return (&Greeter{Name: "x"}).Greet() }
