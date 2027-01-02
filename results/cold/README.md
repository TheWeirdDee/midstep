# Copies against the original

What `npm run cold-copies -- --runs 24 --copies 24 --at-once 1` wrote down on 2 January 2027, with the code of commit `f763e69`. [Cold copies](../../docs/cold-copies.md) explains it.

| File                           | Where                                                             | virtax                                                                                        |
| ------------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [live.json](live.json)         | Our live server, which is a virtual machine                       | 0.1.21, as released                                                                           |
| [released.json](released.json) | A lab: another virtual machine inside that server, with 6 processors | 0.1.30, as released                                                                        |
| [patched.json](patched.json)   | The same lab                                                      | 0.1.30, with [our patch](../../patches/virtax-settle/README.md) and `VIRTAX_SETTLE=writes`    |

`uncaptured` are races in a machine of which nothing had been captured yet. `copies` are copies of one point, taken 2.2 seconds after the start of a race that is decided at 5 seconds. `source` is the race of the captured machine itself. `virtaxBuild` names the control program, which the patch does not change, so it is the same in both lab files. The commit is missing in the files because the code was copied to the server without its history.
