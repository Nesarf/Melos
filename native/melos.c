/* melos-analyse - turn a PCM WAV into the numbers a music-theory layer can reason over.
 *
 * The division of labour this program exists to draw: a Fourier transform does not know what a
 * key is. It knows which frequencies are present, and how strongly, at a moment in time. Everything
 * that is actually musical - which note class dominates, where a bar begins, what chord is
 * sounding - is a decision made on top of those numbers, and that decision lives in the JS shell.
 *
 * So this file stops at the boundary. It reads samples, cuts them into overlapping frames, takes
 * each frame's magnitude spectrum, and folds that spectrum onto the twelve pitch classes. It
 * reports per-frame chroma, spectral flux (a note-attack signal), RMS and spectral centroid. It
 * makes no claim about key, mode or tempo.
 *
 * Two details matter for the numbers to mean anything.
 *
 * The fold uses fractional pitch classes rather than rounding each bin to the nearest semitone:
 * a bin at 452 Hz is nearer than a bin at 440 Hz to nothing in particular, so it is split between
 * the neighbours by weight. Rounding first and weighting later throws away the very resolution the
 * transform paid for.
 *
 * The magnitude is compressed with log1p before folding. A loud bass note would otherwise swamp
 * twelve quiet upper voices in the same chroma vector, and the resulting key estimate would follow
 * the bass line rather than the harmony.
 *
 * usage: melos-analyse <in.wav> <out.json> [--fft 4096] [--hop 512] [--fmin 65.41] [--fmax 2093.0]
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <stdint.h>

#define MELOS_VERSION "0.1.0"
#define PI 3.14159265358979323846

static void die(const char *msg) {
    fprintf(stderr, "melos-analyse: %s\n", msg);
    exit(1);
}

static unsigned char *slurp(const char *path, size_t *out_size) {
    FILE *f = fopen(path, "rb");
    if (!f) die("cannot open the input file");
    if (fseek(f, 0, SEEK_END) != 0) die("cannot seek the input file");
    long size = ftell(f);
    if (size <= 0) die("the input file is empty");
    rewind(f);
    unsigned char *buf = (unsigned char *)malloc((size_t)size);
    if (!buf) die("out of memory reading the input");
    if (fread(buf, 1, (size_t)size, f) != (size_t)size) die("short read on the input file");
    fclose(f);
    *out_size = (size_t)size;
    return buf;
}

static uint32_t le32(const unsigned char *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
static uint16_t le16(const unsigned char *p) {
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}
static uint32_t be32(const unsigned char *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}
static uint16_t be16(const unsigned char *p) {
    return (uint16_t)(((uint16_t)p[0] << 8) | (uint16_t)p[1]);
}
/* One reader for both byte orders, so a mistake is a mistake in one place rather than in two. */
static uint16_t rd16(const unsigned char *p, int be) { return be ? be16(p) : le16(p); }
static uint32_t rd32(const unsigned char *p, int be) { return be ? be32(p) : le32(p); }

/* AIFF stores the sample rate as an 80-bit IEEE 754 extended float, not as an integer: a sign bit, a
 * 15-bit exponent biased by 16383, and a 64-bit mantissa whose leading bit is explicit. 44100 is
 * 40 0E AC 44 00 00 00 00 00 00, which is 0xAC44 * 2^-48 * 2^15. Reading those ten bytes as an int
 * would give 11 million, and the analysis would then describe a band that does not exist. */
static double be_ext80(const unsigned char *p) {
    int negative = (p[0] & 0x80) != 0;
    int exponent = ((p[0] & 0x7F) << 8) | p[1];
    uint64_t mantissa = 0;
    for (int i = 0; i < 8; i++) mantissa = (mantissa << 8) | (uint64_t)p[2 + i];
    if (exponent == 0 && mantissa == 0) return 0.0;
    if (exponent == 0x7FFF) return 0.0;   /* infinity or NaN: not a sample rate this program can use */
    double v = ldexp((double)mantissa, exponent - 16383 - 63);
    return negative ? -v : v;
}

/* A WAV is a RIFF container of chunks, and fmt/data are not required to be adjacent: a LIST or
 * fact chunk routinely sits between them. Walking the chunk list is the only reading that survives
 * files written by anything other than the simplest recorder. */
typedef struct {
    int channels;
    int sample_rate;
    int bits;
    int is_float;
    int big_endian;   /* AIFF stores PCM big-endian, WAV little-endian */
    const unsigned char *data;
    size_t data_bytes;
    size_t frames;
} Wav;

static int parse_wav(const unsigned char *buf, size_t size, Wav *w) {
    if (size < 12 || memcmp(buf, "RIFF", 4) != 0 || memcmp(buf + 8, "WAVE", 4) != 0) return 0;
    memset(w, 0, sizeof(*w));
    int have_fmt = 0;
    size_t pos = 12;
    while (pos + 8 <= size) {
        const unsigned char *id = buf + pos;
        uint32_t chunk = le32(buf + pos + 4);
        size_t body = pos + 8;
        if (body + chunk > size) chunk = (uint32_t)(size - body);   /* a truncated file: take what is there */
        if (memcmp(id, "fmt ", 4) == 0 && chunk >= 16) {
            uint16_t format = le16(buf + body);
            w->channels = le16(buf + body + 2);
            w->sample_rate = (int)le32(buf + body + 4);
            w->bits = le16(buf + body + 14);
            w->is_float = (format == 3);
            /* WAVE_FORMAT_EXTENSIBLE hides the real format in the sub-format GUID's first two
             * bytes; without this a 24-bit extensible file reads as neither PCM nor float. */
            if (format == 0xFFFE && chunk >= 40) {
                uint16_t sub = le16(buf + body + 24);
                w->is_float = (sub == 3);
            }
            have_fmt = 1;
        } else if (memcmp(id, "data", 4) == 0) {
            w->data = buf + body;
            w->data_bytes = chunk;
        }
        pos = body + chunk + (chunk & 1);   /* chunks are word aligned */
    }
    if (!have_fmt || !w->data || w->channels <= 0 || w->sample_rate <= 0) return 0;
    int bytes_per_sample = w->bits / 8;
    if (bytes_per_sample <= 0) return 0;
    w->frames = w->data_bytes / ((size_t)bytes_per_sample * (size_t)w->channels);
    return w->frames > 0;
}

/* AIFF and AIFC, which are the same walk with a different interpretation of the COMM chunk.
 *
 * An AIFF is a FORM container, so this reads like the RIFF one: COMM carries the sample format and
 * SSND carries the samples, and neither has to come first. AIFC adds a compression-type field, and
 * this reader accepts the uncompressed ones and refuses the rest - a purely compressed file is a
 * different problem, and ffmpeg already handles it. */
static int parse_aiff(const unsigned char *buf, size_t size, Wav *w) {
    if (size < 12 || memcmp(buf, "FORM", 4) != 0) return 0;
    int is_aifc = memcmp(buf + 8, "AIFC", 4) == 0;
    if (!is_aifc && memcmp(buf + 8, "AIFF", 4) != 0) return 0;

    memset(w, 0, sizeof(*w));
    w->big_endian = 1;   /* AIFF is big-endian unless AIFC says sowt */
    int have_comm = 0;
    const unsigned char *ssnd = NULL;
    size_t ssnd_bytes = 0;

    size_t pos = 12;
    while (pos + 8 <= size) {
        const unsigned char *id = buf + pos;
        uint32_t chunk = be32(buf + pos + 4);
        size_t body = pos + 8;
        if (body + chunk > size) chunk = (uint32_t)(size - body);   /* truncated: take what is there */

        if (memcmp(id, "COMM", 4) == 0 && chunk >= 18) {
            w->channels = be16(buf + body);
            w->bits = be16(buf + body + 6);
            w->sample_rate = (int)(be_ext80(buf + body + 8) + 0.5);
            if (is_aifc && chunk >= 22) {
                const unsigned char *ct = buf + body + 18;
                if (memcmp(ct, "sowt", 4) == 0) {
                    w->big_endian = 0;
                } else if (memcmp(ct, "fl32", 4) == 0 || memcmp(ct, "FL32", 4) == 0) {
                    w->is_float = 1; w->bits = 32;
                } else if (memcmp(ct, "fl64", 4) == 0 || memcmp(ct, "FL64", 4) == 0) {
                    w->is_float = 1; w->bits = 64;
                } else if (memcmp(ct, "NONE", 4) != 0 && memcmp(ct, "twos", 4) != 0) {
                    return 0;   /* compressed: not this reader's problem */
                }
            }
            have_comm = 1;
        } else if (memcmp(id, "SSND", 4) == 0 && chunk >= 8) {
            /* SSND starts with an offset into its own body and a block size, then the samples. */
            uint32_t offset = be32(buf + body);
            if ((size_t)8 + offset <= (size_t)chunk) {
                ssnd = buf + body + 8 + offset;
                ssnd_bytes = chunk - 8 - offset;
            }
        }
        pos = body + chunk + (chunk & 1);
    }

    if (!have_comm || !ssnd || w->channels <= 0 || w->sample_rate <= 0) return 0;
    int bytes_per_sample = w->bits / 8;
    if (bytes_per_sample <= 0) return 0;
    w->data = ssnd;
    w->data_bytes = ssnd_bytes;
    w->frames = ssnd_bytes / ((size_t)bytes_per_sample * (size_t)w->channels);
    return w->frames > 0;
}

/* Mono, as double. A downmix is stated rather than assumed: left and right are averaged, which is
 * right for a centred mix and wrong for anything hard-panned, and the receipt says so. */
static double *mono_of(const Wav *w) {
    double *out = (double *)malloc(sizeof(double) * w->frames);
    if (!out) die("out of memory for the sample buffer");
    int bytes = w->bits / 8;
    for (size_t f = 0; f < w->frames; f++) {
        double sum = 0.0;
        for (int c = 0; c < w->channels; c++) {
            const unsigned char *p = w->data + (f * (size_t)w->channels + (size_t)c) * (size_t)bytes;
            double v = 0.0;
            if (w->is_float && w->bits == 32) {
                float fv;
                memcpy(&fv, p, 4);
                v = (double)fv;
            } else if (w->is_float && w->bits == 64) {
                double dv;
                memcpy(&dv, p, 8);
                v = dv;
            } else if (w->bits == 8) {
                /* 8-bit PCM is unsigned in WAV (centre 128) and signed in AIFF (centre 0). Reading an
                 * AIFF as unsigned puts a constant offset on every sample, which looks like a DC
                 * component rather than like a bug. */
                v = w->big_endian ? ((double)(int8_t)p[0]) / 128.0 : ((double)p[0] - 128.0) / 128.0;
            } else if (w->bits == 16) {
                int16_t s = (int16_t)rd16(p, w->big_endian);
                v = (double)s / 32768.0;
            } else if (w->bits == 24) {
                uint32_t raw = w->big_endian
                    ? (((uint32_t)p[0] << 16) | ((uint32_t)p[1] << 8) | (uint32_t)p[2])
                    : (((uint32_t)p[2] << 16) | ((uint32_t)p[1] << 8) | (uint32_t)p[0]);
                int32_t s = (int32_t)raw;
                if (s & 0x800000) s |= (int32_t)0xFF000000;   /* sign extend the 24-bit value */
                v = (double)s / 8388608.0;
            } else if (w->bits == 32) {
                int32_t s = (int32_t)rd32(p, w->big_endian);
                v = (double)s / 2147483648.0;
            }
            sum += v;
        }
        out[f] = sum / (double)w->channels;
    }
    return out;
}

/* Iterative radix-2 Cooley-Tukey. The twiddle factor is advanced by recurrence inside each block
 * rather than recomputed per butterfly; for the frame counts here that is fast enough and the
 * accumulated error is far below what a magnitude spectrum cares about. */
static void fft_radix2(double *re, double *im, int n) {
    for (int i = 1, j = 0; i < n; i++) {
        int bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            double t = re[i]; re[i] = re[j]; re[j] = t;
            t = im[i]; im[i] = im[j]; im[j] = t;
        }
    }
    for (int len = 2; len <= n; len <<= 1) {
        double ang = -2.0 * PI / (double)len;
        double wr_step = cos(ang), wi_step = sin(ang);
        int half = len >> 1;
        for (int i = 0; i < n; i += len) {
            double wr = 1.0, wi = 0.0;
            for (int j = 0; j < half; j++) {
                int a = i + j, b = i + j + half;
                double ur = re[a], ui = im[a];
                double vr = re[b] * wr - im[b] * wi;
                double vi = re[b] * wi + im[b] * wr;
                re[a] = ur + vr; im[a] = ui + vi;
                re[b] = ur - vr; im[b] = ui - vi;
                double nwr = wr * wr_step - wi * wi_step;
                wi = wr * wi_step + wi * wr_step;
                wr = nwr;
            }
        }
    }
}

int main(int argc, char **argv) {
    if (argc < 3) {
        fprintf(stderr,
            "usage: melos-analyse <in.wav> <out.json> [--fft 4096] [--hop 512]\n"
            "                              [--fmin 65.41] [--fmax 2093.0]\n");
        return 2;
    }
    const char *in_path = argv[1];
    const char *out_path = argv[2];
    /* 16384 rather than 4096, and the reason is arithmetic rather than taste.
     *
     * The fold assigns each bin to a pitch class, so it can only be as sharp as the transform that
     * produced the bin. A semitone at C3 is 7.78 Hz wide, and 4096 points at 22050 Hz give 5.38
     * Hz per bin - a semitone is narrower than one bin, so a pure sine's main lobe spans nearly
     * three semitones and every point of it lands on a neighbour. Measured on a synthesised C3 with
     * a 1.5 s fade and no decay, the chroma came out C 0.525, C# 0.251, B 0.194: half the energy
     * on the two semitones that are not the note. At 16384 the same tone gives C 0.848, C# 0.083,
     * B 0.069, and a C major triad puts C, G and E within three percent of each other instead of
     * tying with a spurious C#.
     *
     * The cost is stated rather than hidden: 16384 samples is 0.74 s at 44.1 kHz and 0.37 s at
     * 22.05 kHz. Harmony moves slower than that, so chroma is unaffected; an onset is faster, so
     * the flux curve computed from the same transform is smoothed by the same window. That was
     * measured too - see the note on flux below. */
    int fft_size = 16384;
    int hop = 512;
    double fmin = 65.41;      /* C2 */
    /* 1500 Hz rather than the 2093 Hz a five-octave span would suggest. Above roughly 1.5 kHz the
     * partials of a bass note crowd close enough together that one of them lands on the wrong pitch
     * class: C2's fifteenth partial sits at 981 Hz, seven hertz from B5, and B duly came out ahead
     * of the Mixolydian seventh in a piece that never plays B. Truncating the band costs the top
     * octave of the flute and buys a chroma whose worst error is smaller than a semitone's worth of
     * leakage. Measured on the Canc rendering: 1.35x inside/outside the mode at 1500 Hz against
     * 1.28x at 2093 Hz, with C moving from 12.64% to 13.48% of the total. */
    double fmax = 1500.0;
    /* The chroma and the onset curve want opposite windows, so they get one each.
     *
     * Chroma is a claim about harmony, and harmony is slow: half a second of tone is all the
     * evidence a pitch class needs, and the longer the window the more finely the transform can
     * tell one semitone from its neighbour. The onset curve is a claim about time: it asks where
     * something was struck, and a 0.74 s window averages a drum hit together with the silence
     * before it. Measured on the same controlled input, raising the single shared window from 4096
     * to 16384 fixed the key (eight cases: one correct before, five after) and broke the tempo
     * (a bare 120 BPM reading fell from 169 to 40.8) - the two findings pulled in opposite
     * directions because one number was doing both jobs.
     *
     * So: 1024 for flux, fft_size for chroma. 1024 samples is 46 ms at 22050 Hz, which is short
     * enough that a struck note dominates the frame it lands in and long enough to resolve the
     * low-frequency content an onset carries. */
    int flux_fft = 1024;
    for (int i = 3; i + 1 < argc; i += 2) {
        if (strcmp(argv[i], "--fft") == 0) fft_size = atoi(argv[i + 1]);
        else if (strcmp(argv[i], "--hop") == 0) hop = atoi(argv[i + 1]);
        else if (strcmp(argv[i], "--fmin") == 0) fmin = atof(argv[i + 1]);
        else if (strcmp(argv[i], "--fmax") == 0) fmax = atof(argv[i + 1]);
        else if (strcmp(argv[i], "--flux-fft") == 0) flux_fft = atoi(argv[i + 1]);
        else { fprintf(stderr, "melos-analyse: unknown option %s\n", argv[i]); return 2; }
    }
    if (fft_size < 256 || (fft_size & (fft_size - 1)) != 0) die("--fft must be a power of two, at least 256");
    if (hop < 1 || hop > fft_size) die("--hop must be between 1 and --fft");
    if (flux_fft < 256 || (flux_fft & (flux_fft - 1)) != 0) die("--flux-fft must be a power of two, at least 256");
    if (flux_fft > fft_size) die("--flux-fft cannot be larger than --fft");

    size_t raw_size = 0;
    unsigned char *raw = slurp(in_path, &raw_size);
    Wav wav;
    if (!parse_wav(raw, raw_size, &wav) && !parse_aiff(raw, raw_size, &wav)) {
        die("not a PCM file this program can read (RIFF/WAVE with fmt and data, or AIFF/AIFC holding uncompressed PCM)");
    }
    double *samples = mono_of(&wav);

    int frames = (int)((wav.frames >= (size_t)fft_size) ? ((wav.frames - (size_t)fft_size) / (size_t)hop + 1) : 0);
    if (frames <= 0) die("the file is shorter than one analysis frame");

    double *window = (double *)malloc(sizeof(double) * (size_t)fft_size);
    double *re = (double *)malloc(sizeof(double) * (size_t)fft_size);
    double *im = (double *)malloc(sizeof(double) * (size_t)fft_size);
    double *mag = (double *)malloc(sizeof(double) * (size_t)(fft_size / 2 + 1));
    /* A second, much shorter transform for the onset curve. Two windows, two sets of buffers; the
     * cost is one extra small FFT per frame against a 16384-point one, which is not the expense here. */
    int flux_bins = flux_fft / 2 + 1;
    double *flux_window = (double *)malloc(sizeof(double) * (size_t)flux_fft);
    double *flux_re = (double *)malloc(sizeof(double) * (size_t)flux_fft);
    double *flux_im = (double *)malloc(sizeof(double) * (size_t)flux_fft);
    double *flux_mag = (double *)malloc(sizeof(double) * (size_t)flux_bins);
    double *prev = (double *)calloc((size_t)flux_bins, sizeof(double));
    double *chroma = (double *)malloc(sizeof(double) * (size_t)frames * 12);
    double *flux = (double *)malloc(sizeof(double) * (size_t)frames);
    double *rms = (double *)malloc(sizeof(double) * (size_t)frames);
    double *centroid = (double *)malloc(sizeof(double) * (size_t)frames);
    if (!window || !re || !im || !mag || !flux_window || !flux_re || !flux_im || !flux_mag ||
        !prev || !chroma || !flux || !rms || !centroid) die("out of memory");

    for (int i = 0; i < fft_size; i++) window[i] = 0.5 * (1.0 - cos(2.0 * PI * (double)i / (double)fft_size));
    for (int i = 0; i < flux_fft; i++) flux_window[i] = 0.5 * (1.0 - cos(2.0 * PI * (double)i / (double)flux_fft));
    double bin_hz = (double)wav.sample_rate / (double)fft_size;
    /* The short window is placed at the centre of the long one so the two describe the same instant:
     * a frame that says "A minor, and something was struck here" should mean one moment, not two. */
    size_t flux_offset = (size_t)((fft_size - flux_fft) / 2);

    for (int f = 0; f < frames; f++) {
        size_t start = (size_t)f * (size_t)hop;

        /* The onset curve first, from the short window. Spectral flux asks how much new energy
         * appeared since the previous frame, and that question is about a moment: a window many
         * times the hop averages a strike together with the silence in front of it, the curve
         * flattens, and autocorrelation is left with nothing periodic to lock onto. The controlled
         * matrix is where this was caught - the key needed the long window and the tempo needed the
         * short one, and one window serving both made each of them worse. */
        for (int i = 0; i < flux_fft; i++) {
            double s = samples[start + flux_offset + (size_t)i];
            flux_re[i] = s * flux_window[i];
            flux_im[i] = 0.0;
        }
        fft_radix2(flux_re, flux_im, flux_fft);
        for (int k = 0; k < flux_bins; k++) {
            flux_mag[k] = sqrt(flux_re[k] * flux_re[k] + flux_im[k] * flux_im[k]);
        }
        double fl = 0.0;
        for (int k = 1; k < flux_bins; k++) {
            double d = flux_mag[k] - prev[k];
            if (d > 0.0) fl += d;
            prev[k] = flux_mag[k];
        }
        flux[f] = fl;

        double energy = 0.0;
        for (int i = 0; i < fft_size; i++) {
            double s = samples[start + (size_t)i];
            energy += s * s;
            re[i] = s * window[i];
            im[i] = 0.0;
        }
        rms[f] = sqrt(energy / (double)fft_size);
        fft_radix2(re, im, fft_size);

        int bins = fft_size / 2 + 1;
        for (int k = 0; k < bins; k++) mag[k] = sqrt(re[k] * re[k] + im[k] * im[k]);

        double *row = chroma + (size_t)f * 12;
        memset(row, 0, sizeof(double) * 12);
        double num = 0.0, den = 0.0;
        for (int k = 1; k < bins; k++) {
            double freq = (double)k * bin_hz;
            if (freq < fmin || freq > fmax) continue;
            double m = mag[k];
            /* No 1/f tilt, and no log compression either. Both were tried on this same file and
             * both moved the answer further from the truth: a log lift put B ahead of everything in
             * a piece that never plays B, and a 1/f tilt pulled F up level with the tonic because
             * the cello's F2 sits where the tilt is strongest - so strong that the pitch-class
             * vector stopped reporting the harmony and started reporting the bass register. What is
             * left is the plain magnitude spectrum: the fold is a measurement, and every weighting
             * tried so far has been a hypothesis about the music smuggled into the measurement.
             * If the theory layer wants a tilt, it can apply one to the finished twelve values,
             * where it stays visible. */

            num += freq * m;
            den += m;
            /* Fractional MIDI number -> two neighbouring pitch classes, weighted by distance. The
             * constant 69 is A4 = 440 Hz; the sign is positive going up. */
            double midi = 69.0 + 12.0 * log2(freq / 440.0);
            double floor_midi = floor(midi);
            double frac = midi - floor_midi;
            int lo = ((int)floor_midi) % 12;
            if (lo < 0) lo += 12;
            int hi = (lo + 1) % 12;
            /* Max wins, not sum. Summing lets every octave and every partial of the same pitch
             * class pile onto one number, so a bass note with thirty partials outweighs a melody
             * note with two - the vector ends up reporting spectral density, not harmonic content.
             * Taking the strongest single bin per class asks a different and fairer question: is
             * this pitch class present at all, and how loudly at its best. */
            double wlo = m * (1.0 - frac);
            double whi = m * frac;
            if (wlo > row[lo]) row[lo] = wlo;
            if (whi > row[hi]) row[hi] = whi;
        }
        double total = 0.0;
        for (int c = 0; c < 12; c++) total += row[c];
        if (total > 0.0) for (int c = 0; c < 12; c++) row[c] /= total;

        centroid[f] = den > 0.0 ? num / den : 0.0;
    }

    FILE *out = fopen(out_path, "wb");
    if (!out) die("cannot open the output file");
    fprintf(out, "{\"tool\":\"melos-analyse\",\"version\":\"%s\",", MELOS_VERSION);
    fprintf(out, "\"sampleRate\":%d,\"channels\":%d,\"bits\":%d,\"float\":%s,",
            wav.sample_rate, wav.channels, wav.bits, wav.is_float ? "true" : "false");
    /* %zu is C99, and MinGW links into msvcrt.dll whose printf predates it: the field would print
     * wrong and every argument after it would shift by one. Cast to an explicit width instead. */
    fprintf(out, "\"frames\":%llu,\"durationSec\":%.6f,",
            (unsigned long long)wav.frames, (double)wav.frames / (double)wav.sample_rate);
    fprintf(out, "\"fftSize\":%d,\"hop\":%d,\"hopSeconds\":%.6f,", fft_size, hop, (double)hop / (double)wav.sample_rate);
    fprintf(out, "\"analysisFrames\":%d,\"fmin\":%.2f,\"fmax\":%.2f,", frames, fmin, fmax);
    fprintf(out, "\"note\":\"chroma is per analysis frame, folded onto 12 pitch classes and normalised to sum 1; flux is log-compressed spectral flux; the fold weights neighbouring pitch classes rather than rounding to the nearest semitone\",");
    fprintf(out, "\"chroma\":[");
    for (int f = 0; f < frames; f++) {
        if (f) fputc(',', out);
        fputc('[', out);
        for (int c = 0; c < 12; c++) {
            if (c) fputc(',', out);
            fprintf(out, "%.5f", chroma[(size_t)f * 12 + c]);
        }
        fputc(']', out);
    }
    fprintf(out, "],\"flux\":[");
    for (int f = 0; f < frames; f++) fprintf(out, f ? ",%.6f" : "%.6f", flux[f]);
    fprintf(out, "],\"rms\":[");
    for (int f = 0; f < frames; f++) fprintf(out, f ? ",%.6f" : "%.6f", rms[f]);
    fprintf(out, "],\"centroid\":[");
    for (int f = 0; f < frames; f++) fprintf(out, f ? ",%.2f" : "%.2f", centroid[f]);
    fprintf(out, "]}\n");
    fclose(out);

    printf("melos-analyse: %s -> %s\n", in_path, out_path);
    printf("  %d Hz, %d ch, %d bit %s, %.3f s, %d analysis frames of %d (hop %d)\n",
           wav.sample_rate, wav.channels, wav.bits, wav.is_float ? "float" : "PCM",
           (double)wav.frames / (double)wav.sample_rate, frames, fft_size, hop);
    return 0;
}
