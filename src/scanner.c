#include "tokens.h"
#include "tree_sitter/alloc.h"
#include "tree_sitter/parser.h"
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define NONE UINT32_MAX

typedef struct {
  uint32_t start, end, token;
} Step;

// 2 * (name + email + suffix) * 3 + 2 boundaries.
enum { STEPS = 20 };

typedef struct {
  uint32_t position, count, index;
  Step steps[STEPS];
} Scanner;

typedef char scanner_fits_buffer
  [sizeof(Scanner) <= TREE_SITTER_SERIALIZATION_BUFFER_SIZE ? 1 : -1];

static bool undecodable(int32_t c) {
  return c < 0 || (c >= 0xd800 && c <= 0xdfff);
}

static bool space(int32_t c) {
  return c == ' ' || c == '\t' || c == '\r';
}

static bool textual(uint32_t token) {
  switch (token) {
    case NAME_TEXT:
    case EMAIL_TEXT:
    case COMMENT_TEXT:
    case IGNORED_TEXT:
      return true;
    default:
      return false;
  }
}

static int32_t take_scalar(TSLexer *lexer) {
  int32_t first = lexer->lookahead;
  lexer->advance(lexer, false);
  if (first < 0xd800 || first > 0xdfff) return first;
  int32_t low = lexer->lookahead;
  if (first > 0xdbff || low < 0xdc00 || low > 0xdfff) return -1;
  lexer->advance(lexer, false);
  return 0x10000 + ((first - 0xd800) << 10) + (low - 0xdc00);
}

static void advance(Scanner *s, TSLexer *lexer) {
  take_scalar(lexer);
  s->position++;
}

static bool accept(TSLexer *lexer, uint32_t token) {
  lexer->result_symbol = (TSSymbol)token;
  return true;
}

static void push(Scanner *s, enum Token token, uint32_t start, uint32_t end) {
  s->steps[s->count++] = (Step){.start = start, .end = end, .token = token};
}

static void span(
  Scanner *s,
  enum Token start,
  enum Token text,
  enum Token end,
  uint32_t from,
  uint32_t to
) {
  if (from >= to) return;
  push(s, start, from, from);
  push(s, text, from, to);
  push(s, end, to, to);
}

static void
email(Scanner *s, uint32_t open, uint32_t close, uint32_t end, bool first) {
  const uint32_t text_end = close == NONE ? end : close;
  push(s, EMAIL_OPEN, open, open + 1);
  if (open + 1 < text_end) push(s, EMAIL_TEXT, open + 1, text_end);
  else if (first) push(s, MISSING_EMAIL_TEXT, text_end, text_end);
  if (close == NONE) push(s, MISSING_EMAIL_CLOSE, text_end, text_end);
  else push(s, EMAIL_CLOSE, close, close + 1);
}

static void describe(Scanner *s, TSLexer *lexer) {
  *s = (Scanner){0};
  uint32_t open[2] = {NONE, NONE};
  uint32_t close[2] = {NONE, NONE};
  uint32_t word_start[3] = {NONE, NONE, NONE};
  uint32_t word_end[3] = {0, 0, 0};
  uint32_t nul = NONE;
  const bool comment = lexer->lookahead == '#';
  unsigned emails = 0;
  bool inside = false;
  int32_t last = 0;
  lexer->mark_end(lexer);
  while (!lexer->eof(lexer) && lexer->lookahead != '\n') {
    const int32_t c = lexer->lookahead;
    if (nul == NONE && c == 0) nul = s->position;
    if (nul == NONE && !comment) {
      if (inside) {
        if (c == '>') {
          close[emails++] = s->position;
          inside = false;
        }
      } else if (c == '<' && emails < 2) {
        open[emails] = s->position;
        inside = true;
      } else if (!space(c)) {
        if (word_start[emails] == NONE) word_start[emails] = s->position;
        word_end[emails] = s->position + 1;
      }
    }
    last = c;
    advance(s, lexer);
  }
  const bool eof = lexer->eof(lexer);
  const uint32_t content_end = s->position - (last == '\r' && !eof ? 1 : 0);
  const uint32_t line_end = s->position + (eof ? 0 : 1);
  const uint32_t limit = nul < content_end ? nul : content_end;
  const bool has_name = word_start[0] < word_end[0];
  const bool has_email = open[0] != NONE;
  if (comment) {
    push(s, COMMENT_LINE_START, 0, 0);
    push(s, COMMENT_MARKER, 0, 1);
    if (1 < limit) push(s, COMMENT_TEXT, 1, limit);
  } else if (has_name || has_email) {
    const unsigned email_count = open[1] != NONE || !has_name ? 2 : 1;
    push(
      s,
      email_count == 2 ? PAIRED_MAPPING_START : SIMPLE_MAPPING_START,
      0,
      0
    );
    for (unsigned word = 0; word < email_count; word++) {
      span(
        s,
        NAME_START,
        NAME_TEXT,
        NAME_END,
        word_start[word],
        word_end[word]
      );
      if (open[word] == NONE) {
        push(s, MISSING_COMMIT_EMAIL, limit, limit);
        continue;
      }
      email(s, open[word], close[word], limit, word == 0);
    }
    span(
      s,
      IGNORED_START,
      IGNORED_TEXT,
      IGNORED_END,
      word_start[email_count],
      word_end[email_count]
    );
  } else {
    push(s, BLANK_START, 0, 0);
  }
  span(s, IGNORED_START, IGNORED_TEXT, IGNORED_END, nul, content_end);
  if (line_end > content_end) push(s, LINE_ENDING, content_end, line_end);
  else push(s, END_OF_FILE, content_end, content_end);
  s->position = 0;
}

static uint32_t outcome(TSLexer *lexer, uint32_t token) {
  if (!lexer->eof(lexer)) return token;
  switch (token) {
    case MISSING_EMAIL_TEXT:
      return INCOMPLETE_EMAIL_TEXT;
    case MISSING_EMAIL_CLOSE:
      return INCOMPLETE_EMAIL_CLOSE;
    case MISSING_COMMIT_EMAIL:
      return INCOMPLETE_COMMIT_EMAIL;
    default:
      return token;
  }
}

static bool
text(Scanner *s, TSLexer *lexer, const bool *valid, const Step *step) {
  const uint32_t start = s->position;
  bool invalid = false;
  while (s->position < step->end) {
    bool bad = undecodable(take_scalar(lexer));
    if (s->position != start && bad != invalid) {
      for (
        uint32_t ahead = s->position + 1;
        ahead < step->end && undecodable(lexer->lookahead) == bad;
        ahead++
      )
        take_scalar(lexer);
      break;
    }
    invalid = bad;
    s->position++;
    lexer->mark_end(lexer);
  }
  const uint32_t token = invalid ? INVALID_ENCODING : step->token;
  if (!valid[token]) return false;
  if (s->position == step->end) s->index++;
  return accept(lexer, token);
}

static unsigned serialized_length(const Scanner *s) {
  return (unsigned)(offsetof(Scanner, steps) + s->count * sizeof(Step));
}

void *tree_sitter_mailmap_external_scanner_create(void) {
  return ts_calloc(1, sizeof(Scanner));
}

void tree_sitter_mailmap_external_scanner_destroy(void *payload) {
  ts_free(payload);
}

unsigned
tree_sitter_mailmap_external_scanner_serialize(void *payload, char *buffer) {
  if (payload == NULL) return 0;
  const unsigned length = serialized_length(payload);
  memcpy(buffer, payload, length);
  return length;
}

void tree_sitter_mailmap_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  Scanner *s = payload;
  if (s == NULL) return;
  memset(s, 0, sizeof(Scanner));
  if (length < offsetof(Scanner, steps) || length > sizeof(Scanner)) return;
  memcpy(s, buffer, length);
  if (
    s->count > STEPS ||
    s->index > s->count ||
    (s->count != 0 && s->index == s->count) ||
    length != serialized_length(s)
  )
    memset(s, 0, sizeof(Scanner));
}

bool tree_sitter_mailmap_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid
) {
  Scanner *s = payload;
  if (s == NULL || valid[ERROR_SENTINEL]) return false;
  if (s->count == 0) {
    if (lexer->eof(lexer) || !valid[LINE_START]) return false;
    describe(s, lexer);
    return accept(lexer, LINE_START);
  }
  lexer->mark_end(lexer);
  const Step *step = &s->steps[s->index];
  if (s->position < step->start) {
    if (!valid[LAYOUT]) return false;
    while (s->position < step->start) advance(s, lexer);
    lexer->mark_end(lexer);
    return accept(lexer, LAYOUT);
  }
  if (textual(step->token)) return text(s, lexer, valid, step);
  const uint32_t token = outcome(lexer, step->token);
  if (!valid[token]) return false;
  while (s->position < step->end) advance(s, lexer);
  lexer->mark_end(lexer);
  if (++s->index == s->count) *s = (Scanner){0};
  return accept(lexer, token);
}
