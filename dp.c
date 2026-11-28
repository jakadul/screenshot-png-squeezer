// The parse DP of deflate.mjs, in wasm: the same shortest path over the same bit costs, so the sole difference is
// speed. Every array it touches lives here once per deflate call (see layouts below) and JS only reads the result.
#include <stdint.h>

void *memset(void *p, int c, unsigned long n) {
  unsigned char *q = p;
  while (n--) *q++ = (unsigned char)c;
  return p;
}

#define MAXN 4000000

static uint8_t *data_;
static int32_t *start_;
static uint16_t *len_;
static uint16_t *dist_;
static uint8_t *cont_;
static double *ll_ = 0;
static double *dC_ = 0;
static double *cost_;
static uint16_t *plen_;
static uint16_t *pdist_;

static uint16_t LEN_SYM[259];
static uint8_t LEN_EXTRA[259];
static uint16_t DIST_SYM[32769];
static uint8_t DIST_XBITS[30] = {0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13};
static int LEN_XBITS[29] = {0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0};

static double lcost[259];
static double dsym[30];
static double lstep[259];
static uint16_t drops[259];
static double maxGain[259];

static uint32_t rnd_state = 1;
static uint32_t rnd(void) {
  rnd_state ^= rnd_state << 13;
  rnd_state ^= rnd_state >> 17;
  rnd_state ^= rnd_state << 5;
  return rnd_state;
}

void tables(void) {
  int l = 3;
  for (int s = 0; s < 28; s++) {
    for (int k = 0; k < (1 << LEN_XBITS[s]); k++, l++) {
      LEN_SYM[l] = 257 + s;
      LEN_EXTRA[l] = LEN_XBITS[s];
    }
  }
  LEN_SYM[258] = 285;
  LEN_EXTRA[258] = 0;
  int d = 1;
  for (int s = 0; s < 30; s++)
    for (int k = 0; k < (1 << DIST_XBITS[s]); k++, d++) DIST_SYM[d] = s;
}

// Offsets, from one base: nothing is allocated, the caller owns the whole block. n is the longest parse.
//   0                 data_[cap]
//   a                 start_[n+1]
//   b                 len_[cap]
//   c                 dist_[cap]
//   d                 cont_[cap]
//   e                 cost_[n+1]
//   f                 plen_[n+1]
//   g                 pdist_[n+1]
//   h                 ll_[286], dC_[30]
static uint32_t base_;

uint32_t place(uint32_t dataCap, uint32_t pairsCap, uint32_t n) {
  uint32_t o = base_;
  data_ = (uint8_t *)(o);
  o += (dataCap + 7u) & ~7u;
  start_ = (int32_t *)(o);
  o += ((n + 1) * 4u + 7u) & ~7u;
  len_ = (uint16_t *)(o);
  o += (pairsCap * 2u + 7u) & ~7u;
  dist_ = (uint16_t *)(o);
  o += (pairsCap * 2u + 7u) & ~7u;
  cont_ = (uint8_t *)(o);
  o += (dataCap + 7u) & ~7u;
  cost_ = (double *)(o);
  o += ((n + 1) * 8u + 7u) & ~7u;
  plen_ = (uint16_t *)(o);
  o += ((n + 1) * 2u + 7u) & ~7u;
  pdist_ = (uint16_t *)(o);
  o += ((n + 1) * 2u + 7u) & ~7u;
  ll_ = (double *)(o);
  o += (286 * 8u + 7u) & ~7u;
  dC_ = (double *)(o);
  o += (30 * 8u + 7u) & ~7u;
  return o;
}
void setbase(uint32_t b) { base_ = b; }
uint8_t *p_data(void) { return data_; }
int32_t *p_start(void) { return start_; }
uint16_t *p_len(void) { return len_; }
uint16_t *p_dist(void) { return dist_; }
uint8_t *p_cont(void) { return cont_; }
double *p_ll(void) { return ll_; }
double *p_dc(void) { return dC_; }
uint16_t *p_plen(void) { return plen_; }
uint16_t *p_pdist(void) { return pdist_; }

// The cheapest parse of bytes [s, e) under the costs read from ll_/dC_; returns its bit cost (1e30 if impossible).
double dp(int32_t s, int32_t e, double jitter, uint32_t seed) {
  int32_t n = e - s;
  rnd_state = seed * 2654435761u + 1u;
  for (int32_t j = 0; j <= n; j++) cost_[j] = 1e30;
  cost_[0] = 0;
  for (int l = 3; l < 259; l++) lcost[l] = ll_[LEN_SYM[l]] + LEN_EXTRA[l];
  for (int d = 0; d < 30; d++) dsym[d] = dC_[d] + DIST_XBITS[d];
  for (int l = 4; l < 259; l++) lstep[l] = lcost[l] - lcost[l - 1];
  int nDrops = 0;
  for (int l = 4; l < 259; l++)
    if (lstep[l] < 0) drops[nDrops++] = (uint16_t)l;
  for (int k = 1; k < 259; k++) {
    double g = -1e30;
    for (int l = 3; l + k < 259; l++) {
      double v = lcost[l + k] - lcost[l];
      if (v > g) g = v;
    }
    maxGain[k] = g;
  }
  int32_t anchor = -1;
  double anchorCost = 0;
  int32_t anchorReach = 0;
  for (int32_t i = s; i < e; i++) {
    int32_t j = i - s;
    double c = cost_[j];
    if (cont_[i] == 0) anchor = -1;
    double lc = c + ll_[data_[i]];
    if (lc < cost_[j + 1]) {
      cost_[j + 1] = lc;
      plen_[j + 1] = 1;
    }
    int32_t a = start_[i];
    int32_t b = start_[i + 1];
    int32_t room = e - i;
    double delta = cost_[j + 1] - c;
    int dominated = cont_[i + 1] == 1 && i + 1 < e && delta <= 0;
    int32_t covered = 0;
    if (!dominated) {
      if (anchor >= 0 && i - anchor < 259 && c - anchorCost >= maxGain[i - anchor]) covered = anchorReach;
      else if (b > a) {
        anchor = i;
        anchorCost = c;
        int32_t r = len_[b - 1];
        anchorReach = i + (r < room ? r : room);
      }
    }
    int prevL = 2;
    for (int32_t kk = a; kk < b; kk++) {
      int L = len_[kk];
      if (L > room) L = room;
      if (L <= prevL) break;
      int d = dist_[kk];
      double dc = c + dsym[DIST_SYM[d]];
      if (jitter > 0) dc += (double)rnd() / 4294967296.0 * jitter;
      if (i + L <= covered) {
        prevL = L;
        continue;
      }
      if (i + prevL < covered) prevL = covered - i;
      if (dominated) {
        if (prevL == 2) {
          double nc = dc + lcost[3];
          if (nc < cost_[j + 3]) {
            cost_[j + 3] = nc;
            plen_[j + 3] = 3;
            pdist_[j + 3] = (uint16_t)d;
          }
        }
        for (int q = 0; q < nDrops; q++) {
          int l = drops[q];
          if (l <= prevL || l > L || lstep[l] >= delta) continue;
          double nc = dc + lcost[l];
          if (nc < cost_[j + l]) {
            cost_[j + l] = nc;
            plen_[j + l] = (uint16_t)l;
            pdist_[j + l] = (uint16_t)d;
          }
        }
        prevL = L;
        continue;
      }
      for (int l = prevL + 1; l <= L; l++) {
        double nc = dc + lcost[l];
        if (nc < cost_[j + l]) {
          cost_[j + l] = nc;
          plen_[j + l] = (uint16_t)l;
          pdist_[j + l] = (uint16_t)d;
        }
      }
      prevL = L;
    }
  }
  return cost_[n];
}
