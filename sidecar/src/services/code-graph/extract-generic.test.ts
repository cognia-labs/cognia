// Python and Rust: what the file itself settles is certain, the rest is kept by name.

import test from "node:test"
import assert from "node:assert/strict"

import { described } from "../../../test-support/code-index.ts"

const PYTHON = `import os
from .base import Base as B
from a.b import thing
GLOBAL_X = 1
local_count = 2
def top(cb):
    x = 1
    cb()
    thing()
    x.close()
    return helper()
def helper():
    pass
class Animal(B):
    """an animal"""
    def speak(self):
        self.noise()
        self.sleep()
        noise()
        return os.getcwd()
    def noise(self): pass
class Cat(Animal):
    def purr(self):
        self.noise()
`

test("Python: symbols, and none for the locals of a function", async () => {
  const { file, symbols } = await described("m.py", PYTHON)
  assert.deepEqual(symbols, [
    "constant GLOBAL_X",
    "variable local_count",
    "function top",
    "function helper",
    "class Animal",
    "method Animal.speak",
    "method Animal.noise",
    "class Cat",
    "method Cat.purr",
  ])
  assert.equal(file.nodes.find((node) => node.name === "Animal")!.docstring, "an animal")
})

test("Python: calls go by scope, import, self and base class", async () => {
  const { relations } = await described("m.py", PYTHON)
  assert.deepEqual(relations, [
    'file imports Base of ".base"',
    'file imports thing of "a.b"',
    "top calls ?value cb",
    'top calls thing of "a.b"',
    "top calls ?.close",
    "top calls helper",
    "Animal.speak calls Animal.noise",
    'Animal.speak calls Base.sleep of ".base"',
    // A method is not in scope by its bare name.
    "Animal.speak calls ?.noise",
    'Animal.speak calls getcwd of "os"',
    "Cat.purr calls Animal.noise",
    'Animal extends Base of ".base"',
    "Cat extends Animal",
  ])
})

test("Rust: structs, traits, and self within one impl block", async () => {
  const { file, symbols, relations } = await described(
    "src/lib.rs",
    `use crate::foo::Bar;
/// A widget.
pub struct Widget { x: i32 }
pub trait Draw { fn draw(&self); }
impl Draw for Widget { fn draw(&self) { render(); self.other(); Bar::new() } }
impl Widget { pub fn other(&self) {} pub fn more(&self) { self.other() } }
fn render() {}
`
  )
  assert.deepEqual(symbols, [
    "struct Widget",
    "trait Draw",
    "method draw",
    "method other",
    "method more",
    "function render",
  ])
  assert.equal(file.nodes[1]!.docstring, "A widget.")
  assert.equal(file.nodes[1]!.is_exported, 1)
  assert.deepEqual(relations, [
    'file imports Bar of "crate::foo"',
    "draw calls render",
    // Another block's method: its type is not followed.
    "draw calls ?.other",
    'draw calls Bar.new of "crate::foo"',
    "more calls other",
    "Widget implements Draw",
  ])
})
