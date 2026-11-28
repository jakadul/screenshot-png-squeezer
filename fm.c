// The LZ77 match finder of matches.mjs, in wasm. Same binary trees of following bytes, same Pareto lists, so the
// only difference is speed: the trees are the cost of every parse round, not the parse itself.
#include <stdint.h>

#define WINDOW 32768
#define MAX_LEN 258
#define MAX_PAIRS 24
#define HASH_BITS 20

static int32_t *root_;
static int32_t *son_;
static int32_t *start_;
static uint16_t *lens_;
static uint16_t *dists_;
static uint8_t *cont_;
static const uint8_t *data_;
static uint32_t sBase_;
static uint32_t pairsCap_;

uint32_t fm_place(uint32_t n) {
  uint32_t o = sBase_;
  root_ = (int32_t *)o;
  o += ((1u << HASH_BITS) * 4u + 7u) & ~7u;
  son_ = (int32_t *)o;
  o += ((2u * n) * 4u + 7u) & ~7u;
  start_ = (int32_t *)o;
  o += (((n + 1) * 4u) + 7u) & ~7u;
  lens_ = (uint16_t *)o;
  o += ((8u * n + 1024u) * 2u + 7u) & ~7u;
  dists_ = (uint16_t *)o;
  o += ((8u * n + 1024u) * 2u + 7u) & ~7u;
  pairsCap_ = 8u * n + 1024u;
  cont_ = (uint8_t *)o;
  o += ((n + 1) + 7u) & ~7u;
  data_ = (const uint8_t *)o;
  o += ((n + 8u) & ~7u);
  return o;
}
void fm_base(uint32_t b) { sBase_ = b; }
uint8_t *fm_data(void) { return (uint8_t *)data_; }
int32_t *fm_start(void) { return start_; }
uint16_t *fm_len(void) { return lens_; }
uint16_t *fm_dist(void) { return dists_; }
uint8_t *fm_cont(void) { return cont_; }

static int32_t extend(int32_t a, int32_t b, int32_t len, int32_t limit) {
  while (len < limit && data_[a + len] == data_[b + len]) len++;
  return len;
}

// Fill start/lens/dists for every position of data[0..n); returns the pair count.
uint32_t fm_run(uint32_t n, uint32_t depth) {
  for (uint32_t k = 0; k < (1u << HASH_BITS); k++) root_[k] = -1;
  start_[n] = 0;
  uint32_t top = 0;
  for (uint32_t i = 0; i < n; i++) {
    start_[i] = (int32_t)top;
    if (i + 3 > n) continue;
    int32_t limit = (int32_t)(n - i < MAX_LEN ? n - i : MAX_LEN);
    if (limit < MAX_LEN) {
      // The last bytes: a plain backward scan, outside the trees (matches.mjs does the same).
      int32_t bestT = 2;
      for (int32_t c = (int32_t)i - 1; c >= 0 && (int32_t)i - c <= 4096; c--) {
        int32_t l = 0;
        while (l < limit && data_[c + l] == data_[i + l]) l++;
        if (l > bestT) {
          if ((int32_t)(top - (uint32_t)start_[i]) == MAX_PAIRS) break;
          if (top + 1 >= pairsCap_) break;
          lens_[top] = (uint16_t)l;
          dists_[top++] = (uint16_t)((int32_t)i - c);
          bestT = l;
          if (l == limit) break;
        }
      }
      continue;
    }
    uint32_t h = ((uint32_t)data_[i] << 16 | (uint32_t)data_[i + 1] << 8 | data_[i + 2]) * 0x9e3779b1u >> (32 - HASH_BITS);
    int32_t cur = root_[h];
    root_[h] = (int32_t)i;
    int32_t ptr0 = (int32_t)(2 * i + 1);
    int32_t ptr1 = (int32_t)(2 * i);
    int32_t len0 = 0;
    int32_t len1 = 0;
    int32_t best = 2;
    uint32_t cut = depth;
    uint32_t base = top;
    for (;;) {
      if (cur < 0 || (int32_t)i - cur > WINDOW || cut-- == 0) {
        son_[ptr0] = -1;
        son_[ptr1] = -1;
        break;
      }
      int32_t pair = 2 * cur;
      int32_t len = len0 < len1 ? len0 : len1;
      if (data_[cur + len] == data_[i + len]) {
        len = extend(cur, (int32_t)i, len + 1, limit);
        if (len > best) {
          best = len;
          if (top - base >= MAX_PAIRS) {
            for (uint32_t q = base; q + 1 < top; q++) {
              lens_[q] = lens_[q + 1];
              dists_[q] = dists_[q + 1];
            }
            top--;
          }
          lens_[top] = (uint16_t)len;
          dists_[top++] = (uint16_t)((int32_t)i - cur);
          if (len == limit) {
            son_[ptr1] = son_[pair];
            son_[ptr0] = son_[pair + 1];
            break;
          }
        }
      }
      if (data_[cur + len] < data_[i + len]) {
        son_[ptr1] = cur;
        ptr1 = pair + 1;
        cur = son_[ptr1];
        len1 = len;
      } else {
        son_[ptr0] = cur;
        ptr0 = pair;
        cur = son_[ptr0];
        len0 = len;
      }
    }
  }
  start_[n] = (int32_t)top;
  // cont: a position whose matches only continue the one before it.
  cont_[0] = 0;
  cont_[n] = 0;
  for (uint32_t x = 1; x < n; x++) {
    int32_t a = start_[x - 1];
    int32_t b = start_[x];
    int32_t c = start_[x + 1];
    int32_t k = a;
    while (k < b && lens_[k] - 1 < 3) k++;
    int same = (c - b) == (b - k);
    for (int32_t q = b; same && q < c; q++, k++)
      same = dists_[q] == dists_[k] && (lens_[q] == lens_[k] - 1 || (lens_[k] == MAX_LEN && lens_[q] == MAX_LEN));
    cont_[x] = same ? 1 : 0;
  }
  return top;
}
