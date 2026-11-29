use crate::{Error, Result};
use regex::{Regex, RegexBuilder};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
enum Token {
    Word(String),
    Phrase(String),
    Pattern(String),
    Open,
    Close,
    Minus,
    Or,
}
#[derive(Debug)]
enum Expr {
    Text(String),
    Pattern(Regex),
    And(Vec<Expr>),
    Or(Vec<Expr>),
    Not(Box<Expr>),
    Scope(String, Box<Expr>),
    Property(String, Option<String>),
}
pub struct Query {
    root: Expr,
}
fn invalid(message: &str) -> Error {
    Error::Index(format!("Ошибка поискового запроса: {message}"))
}

impl Query {
    pub fn compile(input: &str) -> Result<Self> {
        if input.len() > 8192 {
            return Err(invalid("запрос длиннее 8 КБ"));
        }
        let mut chars = input.chars().peekable();
        let mut tokens = Vec::new();
        while let Some(c) = chars.next() {
            let token = match c {
                c if c.is_whitespace() => continue,
                '(' => Token::Open,
                ')' => Token::Close,
                '-' => Token::Minus,
                '"' | '/' | '[' => {
                    let end = if c == '[' { ']' } else { c };
                    let mut value = String::new();
                    let mut closed = false;
                    while let Some(next) = chars.next() {
                        if next == end {
                            closed = true;
                            break;
                        }
                        if next == '\\' {
                            let escaped = chars.next().ok_or_else(|| {
                                invalid("незавершённая escape-последовательность")
                            })?;
                            if c == '/' && escaped != '/' {
                                value.push('\\');
                            }
                            value.push(escaped);
                        } else {
                            value.push(next);
                        }
                    }
                    if !closed {
                        return Err(invalid(
                            "не закрыты кавычки, регулярное выражение или свойство",
                        ));
                    }
                    if c == '/' {
                        let mut flags = String::new();
                        while chars.peek().is_some_and(|ch| ch.is_ascii_alphabetic()) {
                            let flag = chars.next().unwrap_or_default();
                            if !matches!(flag, 'i' | 'm' | 's') {
                                return Err(invalid("неподдерживаемый флаг регулярного выражения"));
                            }
                            flags.push(flag);
                        }
                        if !flags.is_empty() {
                            value = format!("(?{flags}:{value})");
                        }
                        Token::Pattern(value)
                    } else if c == '[' {
                        Token::Word(format!("[{value}]"))
                    } else {
                        Token::Phrase(value)
                    }
                }
                _ => {
                    let mut word = String::from(c);
                    while let Some(&next) = chars.peek() {
                        if next.is_whitespace()
                            || matches!(next, '(' | ')' | '"')
                            || word.ends_with(':')
                        {
                            break;
                        }
                        word.push(chars.next().unwrap_or_default());
                    }
                    if word == "OR" {
                        Token::Or
                    } else {
                        Token::Word(word)
                    }
                }
            };
            tokens.push(token);
            if tokens.len() > 128 {
                return Err(invalid("слишком много условий (максимум 128)"));
            }
        }
        if tokens.is_empty() {
            return Err(invalid("пустое условие"));
        }
        let mut parser = Parser { tokens, at: 0 };
        let root = parser.expression(0)?;
        if parser.at != parser.tokens.len() {
            return Err(invalid("лишняя закрывающая скобка"));
        }
        Ok(Self { root })
    }
    pub fn excerpt(&self, source: &str) -> String {
        let line = source
            .lines()
            .find(|line| self.root.positive_text(line))
            .unwrap_or(source);
        line.chars().take(220).collect()
    }
    pub fn matches(&self, path: &str, title: &str, source: &str, metadata: &str) -> bool {
        let metadata = serde_json::from_str(metadata).unwrap_or(Value::Null);
        self.root.matches(
            &Context {
                path,
                title,
                metadata: &metadata,
            },
            source,
            false,
        )
    }
}
struct Parser {
    tokens: Vec<Token>,
    at: usize,
}
impl Parser {
    fn expression(&mut self, depth: usize) -> Result<Expr> {
        if depth > 16 {
            return Err(invalid("слишком глубокая вложенность"));
        }
        let mut alternatives = Vec::new();
        loop {
            let mut terms = Vec::new();
            while self.at < self.tokens.len()
                && !matches!(self.tokens[self.at], Token::Or | Token::Close)
            {
                terms.push(self.term(depth + 1)?);
            }
            if terms.is_empty() {
                return Err(invalid("ожидается условие поиска"));
            }
            alternatives.push(Expr::And(terms));
            if self.tokens.get(self.at) != Some(&Token::Or) {
                break;
            }
            self.at += 1;
        }
        Ok(Expr::Or(alternatives))
    }
    fn term(&mut self, depth: usize) -> Result<Expr> {
        if depth > 16 {
            return Err(invalid("слишком глубокая вложенность"));
        }
        let token = self
            .tokens
            .get(self.at)
            .cloned()
            .ok_or_else(|| invalid("нет значения оператора"))?;
        self.at += 1;
        match token {
            Token::Minus => Ok(Expr::Not(Box::new(self.term(depth + 1)?))),
            Token::Open => {
                let result = self.expression(depth + 1)?;
                if self.tokens.get(self.at) != Some(&Token::Close) {
                    return Err(invalid("не закрыта скобка"));
                }
                self.at += 1;
                Ok(result)
            }
            Token::Phrase(value) => Ok(Expr::Text(value.to_lowercase())),
            Token::Pattern(value) => Ok(Expr::Pattern(
                RegexBuilder::new(&value)
                    .case_insensitive(true)
                    .size_limit(1024 * 1024)
                    .dfa_size_limit(1024 * 1024)
                    .build()
                    .map_err(|_| {
                        invalid("недопустимое или слишком сложное регулярное выражение")
                    })?,
            )),
            Token::Word(value) if value.starts_with('[') => {
                let value = &value[1..value.len() - 1];
                let (key, value) = value.split_once(':').map_or((value, None), |(key, value)| {
                    (key, Some(value.trim_matches('"').to_owned()))
                });
                if key.is_empty() {
                    return Err(invalid("пустое имя свойства"));
                }
                Ok(Expr::Property(key.to_owned(), value))
            }
            Token::Word(value) if value.ends_with(':') => {
                let scope = value.trim_end_matches(':');
                if !matches!(
                    scope,
                    "path"
                        | "file"
                        | "content"
                        | "tag"
                        | "line"
                        | "block"
                        | "section"
                        | "task"
                        | "task-todo"
                        | "task-done"
                ) {
                    return Err(invalid("неизвестный оператор"));
                }
                Ok(Expr::Scope(scope.into(), Box::new(self.term(depth + 1)?)))
            }
            Token::Word(value) => Ok(Expr::Text(value.to_lowercase())),
            _ => Err(invalid("ожидается текст, группа или регулярное выражение")),
        }
    }
}
struct Context<'a> {
    path: &'a str,
    title: &'a str,
    metadata: &'a Value,
}
impl Expr {
    fn tag_matches(&self, context: &Context<'_>, tag: &str) -> bool {
        match self {
            Self::Text(value) => tag.eq_ignore_ascii_case(value.trim_start_matches('#')),
            Self::And(values) => values.iter().all(|value| value.tag_matches(context, tag)),
            Self::Or(values) => values.iter().any(|value| value.tag_matches(context, tag)),
            Self::Not(value) => !value.tag_matches(context, tag),
            _ => self.matches(context, tag, true),
        }
    }
    fn positive_text(&self, text: &str) -> bool {
        match self {
            Self::Text(value) => text.to_lowercase().contains(value),
            Self::Pattern(regex) => regex.is_match(text),
            Self::And(values) | Self::Or(values) => {
                values.iter().any(|value| value.positive_text(text))
            }
            Self::Scope(scope, value) if !matches!(scope.as_str(), "path" | "file" | "tag") => {
                value.positive_text(text)
            }
            _ => false,
        }
    }
    fn matches(&self, context: &Context<'_>, text: &str, scoped: bool) -> bool {
        match self {
            Self::Text(value) => {
                text.to_lowercase().contains(value)
                    || (!scoped
                        && (context.path.to_lowercase().contains(value)
                            || context.title.to_lowercase().contains(value)))
            }
            Self::Pattern(regex) => regex.is_match(text),
            Self::And(values) => values
                .iter()
                .all(|value| value.matches(context, text, scoped)),
            Self::Or(values) => values
                .iter()
                .any(|value| value.matches(context, text, scoped)),
            Self::Not(value) => !value.matches(context, text, scoped),
            Self::Property(key, expected) => {
                let Some(value) = context
                    .metadata
                    .get("properties")
                    .and_then(|props| props.get(key))
                else {
                    return false;
                };
                let Some(expected) = expected else {
                    return true;
                };
                if expected == "null" {
                    return value.is_null();
                }
                let equal = |value: &Value| {
                    value
                        .as_str()
                        .map_or_else(|| value.to_string(), str::to_owned)
                        .to_lowercase()
                        == expected.to_lowercase()
                };
                value
                    .as_array()
                    .map_or_else(|| equal(value), |values| values.iter().any(equal))
            }
            Self::Scope(scope, query) => {
                let test = |unit: &str| query.matches(context, unit, true);
                match scope.as_str() {
                    "path" => test(context.path),
                    "file" => test(context.path.rsplit('/').next().unwrap_or(context.path)),
                    "content" => test(text),
                    "tag" => context
                        .metadata
                        .get("tags")
                        .and_then(Value::as_array)
                        .is_some_and(|tags| {
                            tags.iter()
                                .filter_map(Value::as_str)
                                .any(|tag| query.tag_matches(context, tag))
                        }),
                    "line" => text.lines().any(test),
                    "block" => {
                        let prepared = crate::obsidian::prepare(text);
                        pulldown_cmark::Parser::new_ext(&prepared, crate::markdown::options())
                            .into_offset_iter()
                            .any(|(event, range)| {
                                matches!(
                                    event,
                                    pulldown_cmark::Event::Start(
                                        pulldown_cmark::Tag::Paragraph
                                            | pulldown_cmark::Tag::CodeBlock(_)
                                            | pulldown_cmark::Tag::Heading { .. }
                                            | pulldown_cmark::Tag::Item
                                            | pulldown_cmark::Tag::Table(_)
                                    )
                                ) && test(&prepared[range])
                            })
                    }
                    "section" => {
                        let headings = crate::markdown::parse(text).headings;
                        let mut starts = vec![0];
                        starts.extend(headings.iter().map(|heading| heading.start));
                        starts.push(text.len());
                        starts.sort_unstable();
                        starts.dedup();
                        starts
                            .windows(2)
                            .any(|range| test(&text[range[0]..range[1]]))
                    }
                    "task" | "task-todo" | "task-done" => {
                        let prepared = crate::obsidian::prepare(text);
                        pulldown_cmark::Parser::new_ext(&prepared, crate::markdown::options())
                            .into_offset_iter()
                            .any(|(event, range)| {
                                if let pulldown_cmark::Event::TaskListMarker(checked) = event {
                                    (scope == "task"
                                        || (scope == "task-done" && checked)
                                        || (scope == "task-todo" && !checked))
                                        && test(
                                            prepared[range.end..]
                                                .lines()
                                                .next()
                                                .unwrap_or("")
                                                .trim(),
                                        )
                                } else {
                                    false
                                }
                            })
                    }
                    _ => false,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn check(query: &str, text: &str) -> bool {
        Query::compile(query).unwrap().matches("Projects/Note.md", "Note", text, r##"{"tags":["work"],"properties":{"status":"Draft","aliases":["Example"],"empty":null}}"##)
    }
    #[test]
    fn boolean_scopes_and_regex() -> Result<()> {
        assert!(check(
            r#"("hello world" OR goodbye) -absent path:Projects tag:#work [status:Draft]"#,
            "hello world"
        ));
        assert!(!check("line:(alpha beta)", "alpha\nbeta"));
        assert!(check("line:(alpha OR beta)", "alpha\nbeta"));
        assert!(check("block:(alpha beta)", "alpha\nbeta"));
        assert!(!check("block:(alpha beta)", "alpha\n\nbeta"));
        assert!(check(
            "task-todo:/buy.*milk/",
            "- [ ] buy fresh milk\n- [x] done"
        ));
        assert!(!check("task-done:milk", "- [ ] buy milk"));
        assert!(check("[aliases:Example] [empty:null]", ""));
        assert!(!check("section:(alpha beta)", "# One\nalpha\n# Two\nbeta"));
        assert!(check(r#"content:"a b""#, "a b"));
        assert!(check("/hello.world/s", "hello\nworld"));
        assert!(check("/HELLO/i", "hello"));
        assert!(Query::compile("[имя:мысль]")?.matches(
            "A.md",
            "",
            "",
            r#"{"properties":{"имя":"Мысль"}}"#
        ));
        Ok(())
    }
    #[test]
    fn reports_invalid_queries_without_panicking() {
        for query in [
            "word OR",
            "(word",
            "word)",
            "unknown:value",
            "path:",
            "\"unclosed",
            "/(broken/",
            "/test/g",
            "-",
            "[]",
        ] {
            assert!(Query::compile(query).is_err(), "{query}");
        }
        assert!(Query::compile(&"(".repeat(100)).is_err());
    }
}
