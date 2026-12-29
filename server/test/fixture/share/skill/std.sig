# A small stand-in for the toolchain's list of standard library signatures.
struct std.Vec<T> { items: buf<T> }
fn std.Vec.new<T: ?Discard>() -> std.Vec<T>
fn std.Vec.push<T: ?Discard>(mut v: std.Vec<T>, move x: T)
fn std.Vec.len<T: ?Discard>(v: std.Vec<T>) -> u64
fn std.Vec.get<T: std.Clone>(v: std.Vec<T>, i: u64) -> T fails { std.NotFound }
fn std.Vec.get_view<T: ?Discard>(v: std.Vec<T>, i: u64) -> std.Option<view T>
fn std.Vec.map<T, U>(v: std.Vec<T>, f: T -> U) -> std.Vec<U>
enum std.Option<T> { None, Some { value: T } }
fn std.Option.is_some<T>(o: std.Option<T>) -> bool
enum std.Result<T, E> { Ok { value: T }, Err { error: E } }
struct std.NotFound {}
trait std.Clone
trait std.Eq
trait std.Show
fn std.text.trim(s: str) -> str
fn std.text.len(s: str) -> u64
extern service std.sys.Stdio
fn std.sys.Stdio.write_out(s: str) needs { std.sys.Stdio } fails { std.sys.IoError }
struct std.sys.IoError { path: str }
layer std.sys.Stdio.Null: std.sys.Stdio
struct std.Map<K, V> { priv keys: buf<K>, priv values: buf<V>, priv slots: buf<u64> }
fn std.Map.len<K, V>(m: std.Map<K, V>) -> u64
fn std.bytes.starts_with(d: [u8], prefix: [u8]) -> bool
fn std.sys.Stdio.eprintln(s: str)
fn std.text.starts_with(s: str, prefix: str) -> bool
