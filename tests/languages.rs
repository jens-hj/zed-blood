//! The Tree-sitter queries, run by the `tree-sitter` program over real code, and the tasks behind the run buttons.
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use zed_extension_api::serde_json::{self, Value};

fn root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

fn languages() -> PathBuf {
    root().join("languages/blood")
}

fn read(name: &str) -> String {
    std::fs::read_to_string(languages().join(name)).unwrap()
}

/// What a query finds: the row and the text of each capture, by its name.
struct Match {
    pattern: usize,
    captures: BTreeMap<String, (usize, String)>,
}

impl Match {
    fn text(&self, capture: &str) -> Option<&str> {
        self.captures.get(capture).map(|(_, text)| text.as_str())
    }
}

/// The matches of a query in the order Zed sees them, or nothing without the program.
fn matches(query: &str, source: &str) -> Option<Vec<Match>> {
    if Command::new("tree-sitter")
        .arg("--version")
        .output()
        .is_err()
    {
        eprintln!("there is no tree-sitter on the PATH: {query} was not tried");
        return None;
    }
    static FILES: AtomicUsize = AtomicUsize::new(0);
    let nth = FILES.fetch_add(1, Ordering::Relaxed);
    let file = std::env::temp_dir().join(format!("zed-blood-{}-{nth}.blood", std::process::id()));
    std::fs::write(&file, source).unwrap();
    let out = Command::new("tree-sitter")
        .arg("query")
        .args([&languages().join(query), &file])
        .current_dir(root().join("grammar"))
        .output();
    std::fs::remove_file(&file).unwrap();
    let out = out.unwrap();
    assert!(
        out.status.success(),
        "{query}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let mut found = Vec::new();
    for line in String::from_utf8(out.stdout).unwrap().lines() {
        if let Some(pattern) = line.strip_prefix("  pattern: ") {
            found.push(Match {
                pattern: pattern.trim().parse().unwrap(),
                captures: BTreeMap::new(),
            });
        } else if let Some(capture) = line.strip_prefix("    capture: ") {
            // `0 - run, start: (2, 7), end: (2, 11), text: `main``, without the text when it has several lines.
            let (name, place) = capture.split_once(", start: (").unwrap();
            let name = name.split_once(" - ").map_or(name, |(_, name)| name);
            let row = place.split_once(',').unwrap().0.parse().unwrap();
            let text = place
                .split_once("text: `")
                .map_or("", |(_, text)| text.strip_suffix('`').unwrap());
            found
                .last_mut()
                .unwrap()
                .captures
                .insert(name.into(), (row, text.into()));
        }
    }
    Some(found)
}

#[test]
fn every_query_fits_the_grammar() {
    for entry in std::fs::read_dir(languages()).unwrap() {
        let name = entry.unwrap().file_name().into_string().unwrap();
        if name.ends_with(".scm") {
            matches(&name, "namespace a\nfn main() {}\n");
        }
    }
}

#[test]
fn code_inside_a_string_is_marked_as_code() {
    let source = "namespace a\nfn f() { \"x ${o.total} $y\" }\n";
    let Some(all) = matches("highlights.scm", source) else {
        return;
    };
    let code: Vec<_> = all.iter().filter_map(|m| m.text("embedded")).collect();
    assert_eq!(code, ["${o.total}"]);
    // The last pattern for a node counts, so nothing may overrule the colour of either end.
    for end in ["${", "}"] {
        let last = all
            .iter()
            .flat_map(|m| m.captures.iter().map(move |c| (m.pattern, c)))
            .filter(|(_, (_, (row, text)))| *row == 1 && text == end)
            .max_by_key(|(pattern, _)| *pattern);
        assert_eq!(
            last.map(|(_, (name, _))| name.as_str()),
            Some("punctuation.special"),
            "{end}"
        );
    }
}

/// SQL has no place for a gap where a value goes, HTML does.
#[test]
fn sql_is_shown_the_values_of_a_query() {
    for (string, last) in [
        ("sql\"a = $name\"", "name"),
        ("sql\"a = ${o.id}\"", "o.id"),
        ("sql\"\"\"a = $name\"\"\"", "name"),
        ("sql\"a = $5\"", "5"),
        ("html\"<b>$name\"", "<b>"),
    ] {
        let source = format!("namespace a\nfn f() {{ {string} }}\n");
        let Some(all) = matches("injections.scm", &source) else {
            return;
        };
        let shown: Vec<_> = all
            .iter()
            .filter_map(|m| m.text("injection.content"))
            .collect();
        assert_eq!(shown, [last], "{string}");
    }
}

#[test]
fn the_outline_shows_a_namespace_as_one_name() {
    let Some(items) = matches("outline.scm", "namespace shop.tools\n\npub fn main() {}\n") else {
        return;
    };
    assert_eq!(
        items
            .iter()
            .filter_map(|m| m.text("name"))
            .collect::<Vec<_>>(),
        ["shop.tools", "main"]
    );
}

/// The tag of every pattern in `runnables.scm`, with the names it gives to its task.
fn runnables() -> Vec<(String, BTreeSet<String>)> {
    let text = read("runnables.scm");
    let mut patterns = Vec::new();
    let mut names = BTreeSet::new();
    for line in text.lines().filter(|l| !l.starts_with(';')) {
        for word in line.split('@').skip(1) {
            let name: String = word
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_')
                .collect();
            if name.starts_with("blood_") {
                names.insert(name);
            }
        }
        if let Some((_, tag)) = line.split_once("(#set! tag ") {
            patterns.push((tag.trim_end_matches(')').into(), std::mem::take(&mut names)));
        }
    }
    patterns
}

/// The run buttons of a file as Zed shows them: one a row, and of several matches the last.
fn buttons(source: &str) -> Option<BTreeMap<usize, String>> {
    let tags = runnables();
    let mut rows = BTreeMap::new();
    for m in matches("runnables.scm", source)? {
        let item = m.text("blood_test").or(m.text("blood_bench"));
        let words = [Some(tags[m.pattern].0.as_str()), m.text("blood_ns"), item];
        rows.insert(
            m.captures["run"].0,
            words.into_iter().flatten().collect::<Vec<_>>().join(" | "),
        );
    }
    Some(rows)
}

#[track_caller]
fn assert_buttons(source: &str, want: &[(usize, &str)]) {
    if let Some(found) = buttons(source) {
        assert_eq!(
            found,
            want.iter()
                .map(|(row, words)| (*row, words.to_string()))
                .collect()
        );
    }
}

#[test]
fn a_run_button_names_the_item_it_stands_beside() {
    assert_buttons(
        r#"namespace shop

pub fn main() {}
test "adds" {}

namespace shop.tools
fn main() {}
test "a, b: (c).d" {}
prop "holds" (n: u64) {}
pub fn bench_x(mut b: std.perf.Bencher) -> u64 { 1 }
fn helper() {}
"#,
        &[
            (2, "blood-main | shop"),
            (3, "blood-test | shop | adds"),
            (6, "blood-main | shop.tools"),
            (7, "blood-test | shop.tools | a, b: (c).d"),
            (8, "blood-prop | shop.tools | holds"),
            (9, "blood-bench | shop.tools | bench_x"),
        ],
    );
}

#[test]
fn a_file_without_a_namespace_runs_by_its_name() {
    assert_buttons(
        "fn main() {}\ntest \"adds\" {}\nprop \"holds\" (n: u64) {}\npub fn bench_x(mut b: std.perf.Bencher) -> u64 { 1 }\n",
        &[
            (0, "blood-script"),
            (1, "blood-test-file"),
            (2, "blood-test-file"),
            (3, "blood-bench-file"),
        ],
    );
}

#[test]
fn only_plain_text_gets_into_a_shell_command() {
    let titles = [
        "$(touch x)",
        "`touch x`",
        "a\\\"b",
        "a \\$HOME",
        "two\nlines",
        "a \u{201d}; touch x; \u{201c}",
    ];
    let items: String = titles
        .iter()
        .map(|t| format!("test \"{t}\" {{}}\nprop \"{t}\" (n: u64) {{}}\n"))
        .collect();
    let rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 13, 14].map(|row| (row, "blood-test-file"));
    assert_buttons(&format!("namespace shop\n{items}"), &rows);
    // The grammar allows a comment inside a namespace's name.
    assert_buttons(
        "namespace shop // $(touch x)\n  .tools\nfn main() {}\ntest \"adds\" {}\nprop \"holds\" (n: u64) {}\npub fn bench_x(mut b: std.perf.Bencher) -> u64 { 1 }\n",
        &[
            (2, "blood-script"),
            (3, "blood-test-file"),
            (4, "blood-test-file"),
            (5, "blood-bench-file"),
        ],
    );
    assert_buttons(
        "namespace shop.r#type\nfn main() {}\n",
        &[(1, "blood-main | shop.r#type")],
    );
}

#[test]
fn names_of_numbers_and_booleans_show_their_value_while_debugging() {
    let source = r#"namespace a

fn total(items: Vec<Item>, scale: u64, label: str) -> u64 {
    let sum: u64 = 0
    let title: str = "x"
    let shop = Shop { items }
    let kind = .Big { by: 5 }
    let text = "x ${scale}"
    for item in items {
        let cost = item.price * scale
        if cost > limit { continue }
        sum += cost
    }
    let ready = true
    while ready { ready = false; label = "y"; label = other }
    let first = ns[i]
    maybe ?? 0
    kind is .Small
    label == "x"
    kind == .Small
    left == 3
    give(move shop, !done, label, sum)
}
"#;
    let Some(all) = matches("debugger.scm", source) else {
        return;
    };
    let mut found: BTreeMap<usize, BTreeSet<&str>> = BTreeMap::new();
    for (row, name) in all.iter().filter_map(|m| m.captures.get("debug-variable")) {
        found.entry(*row).or_default().insert(name);
    }
    let lines: Vec<_> = found
        .iter()
        .map(|(row, names)| format!("{row} {}", Vec::from_iter(names.iter().copied()).join(" ")))
        .collect();
    let want = [
        "2 scale",
        "3 sum",
        "9 cost scale",
        "10 cost limit",
        "11 cost sum",
        "13 ready",
        "14 ready",
        "15 first i",
        "20 left",
        "21 done",
    ];
    assert_eq!(lines, want);
    assert!(
        all.iter()
            .filter(|m| m.captures.contains_key("debug-scope"))
            .count()
            > 3
    );
}

fn tasks() -> Vec<Value> {
    serde_json::from_str(&read("tasks.json")).unwrap()
}

fn strings<'a>(task: &'a Value, key: &str) -> Vec<&'a str> {
    task[key]
        .as_array()
        .into_iter()
        .flatten()
        .map(|v| v.as_str().unwrap())
        .collect()
}

/// What Zed fills in: the names behind each `$ZED_`. A `$$` reaches the shell as `$`, for the shell to fill in itself.
fn filled_in(text: &str) -> Vec<String> {
    let text = text.replace("$$", "");
    let names = text.split("$ZED_").skip(1);
    names
        .map(|rest| {
            rest.chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_')
                .collect()
        })
        .collect()
}

#[test]
fn no_task_pastes_a_file_name_or_a_selection_into_its_shell_command() {
    for task in tasks() {
        for name in strings(&task, "args").into_iter().flat_map(filled_in) {
            let risky = ["FILE", "DIRNAME", "STEM", "SELECTED_TEXT", "RELATIVE"];
            assert!(
                !risky.iter().any(|r| name.starts_with(r)),
                "{}: {name}",
                task["label"]
            );
        }
    }
}

#[test]
fn a_button_has_a_task_and_a_task_finds_its_names() {
    let (patterns, tasks) = (runnables(), tasks());
    let with_task: BTreeSet<_> = tasks.iter().flat_map(|t| strings(t, "tags")).collect();
    assert_eq!(
        patterns
            .iter()
            .map(|(tag, _)| tag.as_str())
            .collect::<BTreeSet<_>>(),
        with_task
    );
    for task in &tasks {
        let tags = strings(task, "tags");
        let words = [vec![task["label"].as_str().unwrap()], strings(task, "args")].concat();
        for name in words.into_iter().flat_map(filled_in) {
            let Some(name) = name.strip_prefix("CUSTOM_") else {
                continue;
            };
            assert!(
                !tags.is_empty(),
                "{}: {name} without a button",
                task["label"]
            );
            // Zed hides a task whose variables are not all set.
            for (tag, names) in patterns
                .iter()
                .filter(|(tag, _)| tags.contains(&tag.as_str()))
            {
                assert!(
                    names.contains(name),
                    "{}: {name} beside {tag}",
                    task["label"]
                );
            }
        }
    }
}
