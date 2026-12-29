# The packages that come with the toolchain.
fn http.get(url: str) -> http.Response
struct http.Response { status: u16 }
fn csv.parse(text: str) -> std.Vec<str>
