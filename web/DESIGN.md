# How the web app looks, and why

Midstep looks like a measuring instrument, not like a poster. Everything it draws comes from one symbol: a job as a line that is interrupted at a point, and copies that branch off from there while the job itself goes on.

## What means what

| Sign                  | Always means                                                                  |
| --------------------- | ----------------------------------------------------------------------------- |
| Solid line or border  | The original job                                                              |
| Dashed line or border | A copy, or a way to one                                                       |
| Diamond               | A point. Filled when it was or is ready, empty when nothing can start from it |
| Orange `#ff754b`      | What failed, and the edge that a copy cannot cross                            |
| Green `#74d6a0`       | What passed. Never "good" in general                                          |
| White                 | What is chosen, and the one thing on a page that most people came for         |

A shape or a word always says the same as the colour. A state is a mark and a word (`Mark` in [ui.tsx](src/ui.tsx)).

## Tokens

They are in [base.css](src/styles/base.css). The site, the start page and the console each have a sheet of their own on top.

| What              | Value                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------- |
| Ground and panels | `#080909`, `#141617`, `#1a1d1f`                                                              |
| Lines             | `#2c3032` between things, `#474d50` around controls                                          |
| Text              | `#f1f1ee`, `#a0a5a7` for what explains it, `#868c8f` for the least                           |
| Type              | Host Grotesk for words. Red Hat Mono for what a program wrote: times, hashes, paths, output  |
| Sizes             | First heading 40 to 66 px, section heading 28 to 44 px, text 16 px, smallest 12 px           |
| Corners           | 6 px on controls, 8 to 10 px on boxes                                                        |
| Width             | 1240 px of content at most. The bar at the top is 64 px high, 56 px on a phone               |
| Motion            | 0.14 s on controls, 0.22 to 0.24 s when something opens. The first picture takes 2.2 s, once |

Both fonts are served from the site itself.

## Rules

- **A number has its sample size next to it**, and comes from a file in `results/`. The start page takes them in when the site is built (`recording()` in [vite.config.ts](vite.config.ts)), so nobody types one and it is whole before anything has been asked for.
- **What is recorded says so**, with its day, its commit and a link to the job on GitHub. The footer is the only thing on the public site that says what is there now.
- **Motion shows an order in which something happened.** Words and numbers never wait for it. With `prefers-reduced-motion` nothing moves, and there is no button to play it.
- **A way that is closed says why**, next to the button. The server decides, and the page only repeats it.
- **On a phone the same content is in another arrangement**, not smaller. The picture at the top becomes a timeline from top to bottom, and each step of the state machine opens in its place.
- No gradients, glows, stock pictures, logos of customers or numbers without a source.

## What we looked at

On 29 December 2026, at 1440 and at 390 pixels. We took no code, text, picture or layout from any of them.

| Site                                                                                                 | What we saw                                                                              | Taken from it                                                | Left                                                     |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------- |
| [Resend](https://resend.com)                                                                         | One message in a 96 px serif, a header of 58 px, and a first screen that is mostly empty | One message first, and real code further down                | The emptiness: our picture has to be on the first screen |
| [Railway](https://railway.com)                                                                       | A 48 px heading over an illustration, services drawn as nodes                            | A system drawn as nodes and edges that carry meaning         | The scenery                                              |
| [Linear](https://linear.app)                                                                         | A 44 px heading, the product itself on the first screen, hairlines instead of boxes      | Density, hairlines, and one bright button                    | Its console layout                                       |
| [Trigger.dev](https://trigger.dev)                                                                   | A 60 px heading, and its green only on the main button                                   | Runs and their states as the main thing to show              | A colour for the brand: ours only stand for states       |
| [Baseten](https://www.baseten.co)                                                                    | A 104 px heading on white, square buttons, a strict grid                                 | A footer in plain columns                                    | The scale                                                |
| [fadex](https://fadex-portfolio.vercel.app)                                                          | Careful motion. On a wide screen nothing could be read for the first seconds             | A way to play a movement again                               | Anything that hides words until it has played            |
| [designengineer.fyi](https://designengineer.fyi)                                                     | Our browser without a window got an empty page after 4.5 seconds                         | The same warning                                             |                                                          |
| [Refero, a changelog style](https://styles.refero.design/style/a5cc9b0f-d274-458a-b990-d18482b70838) | Tokens in a table: `#08090a`, hairlines, no other colour                                 | Writing ours down like this                                  | Its exact values                                         |
| [toools](https://toools.design)                                                                      | A 48 px heading, and categories in a column at the left                                  | The list of documents at the left                            |                                                          |
| [CTA Gallery](https://cta.gallery), [Footer](https://footer.design)                                  | Collections of last sections and footers                                                 | A last section with one sentence and one main button         | Oversized names in the footer                            |
| [Scroll Shaders](https://scrollshaders.com)                                                          | A 104 px heading in an orange glow                                                       | Nothing. A texture would say nothing here                    | Shaders                                                  |
| [The Big Lime](https://thebiglime.com)                                                               | A 112 px heading, partly behind a box about cookies                                      | Nothing may cover the first sentence                         |                                                          |
| [Dowser](https://dowser.vercel.app)                                                                  | An 81 px heading with a diagram beside it. The menu says "How it works" and "Proof"      | Words next to a diagram, and those two questions in the menu | Its drawing                                              |

[Land-book](https://land-book.com) answered our browser with an error 403, so we did not see it.
