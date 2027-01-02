# A patch for virtax: copies with their memory in place

`settle.patch` changes virtax's virtual machine monitor (`worker/vmm`), release 0.1.30. With it, a machine that is started from a point has its memory ready before its first instruction. Why that matters is in [Copies that do not behave like the original](../../docs/cold-copies.md). virtax confirmed the cause in [issue 3355](https://github.com/boxd-sh/virtax/issues/3355): it is by design, and now in its documentation. **This patch is our experiment.** virtax has not taken it over. A choice of this kind is open there as a request, with no promise and no date.

Nothing in Midstep needs it. The public Midstep server runs virtax as released, without it.

## Licence

**These files are not under Midstep's licence.** The patch is a change to the core of virtax, and has the licence of that core: the [PolyForm Noncommercial License 1.0.0](LICENSE-PolyForm-Noncommercial-1.0.0.md) with the [Virtax Small Company Exception](LICENSE-Virtax-Small-Company-Exception.md).

Required Notice: Copyright (c) 2026 Azin Tech Operating Company B.V.

## What it does

It is off unless the worker's environment says otherwise, and then it applies to every machine started from a point:

| `VIRTAX_SETTLE` | Before the machine runs                                                             | What it costs                                     |
| --------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------- |
| `no`, or unset  | Nothing, as in the release                                                          | Nothing                                           |
| `reads`         | Every page that the point has can be read. The first write to each is still a fault | Time. Memory stays shared with other copies       |
| `writes`        | Every page that the point has is the copy's own and can be written                  | Time, and as much memory as the point has written |

It works in three steps, before the machine's state is set. So the machine's clocks do not count them, and none of its devices is at work yet.

1. **In the monitor's own mapping.** `madvise` with `MADV_POPULATE_READ` and then `MADV_POPULATE_WRITE` fetches each page, and copies it. Pages that the point never wrote are left alone. They are known by their frame: virtax's host module maps one page of zeros for all of them.
2. **In KVM.** `KVM_PRE_FAULT_MEMORY` maps the same pages for the machine's processors. virtax already uses this call after a capture, on a hidden processor that never runs.
3. **In the hypervisor below, if there is one.** On a host that is itself a virtual machine, the hypervisor under it keeps page tables of its own, and fills an entry only when a processor touches the page. So that hidden processor runs for once: 32 bytes of code that touch every page. Its code and tables are put into pages of the machine, whose contents are put back afterwards.

After that, virtax's own refill is not started for this copy. It would map every page a second time, and the hypervisor below then drops what step 3 had filled.

## Try it

```sh
git clone --branch v0.1.30 https://github.com/boxd-sh/virtax && cd virtax
git apply /path/to/midstep/patches/virtax-settle/settle.patch
cargo build --release --locked -p virtax-vmm
```

On a worker **that you can do without**: put the new `virtax-vmm` in the place of the old one, set `VIRTAX_SETTLE=writes` in the environment of `virtax-worker`, and restart it. Then, from this repository, `npm run cold-copies` shows the difference.

The tests that need a processor:

```sh
cargo test --locked -p virtax-vmm --lib                        # no special rights
cargo test --locked -p virtax-vmm --lib -- --ignored           # as root, with /dev/kvm
cargo test --locked -p virtax-vmm --lib -- --ignored --nocapture what_a_first_touch_costs
```

The last one is the measurement of a page's first touch at each of the three steps. It needs no cluster.

## Limits

- It was tried on one kind of host: an AMD server that is a virtual machine itself. Step 3 is skipped on bare metal, and **nothing here was measured on bare metal**.
- x86-64 only. On arm64 step 1 is done and the rest is not, and that was not tried.
- It is for all copies on a worker or for none. In virtax proper it should be a choice per machine.
- The machine that a point was taken _of_ also loses its mappings at each capture. The patch does not change that.
- It ends after ten seconds of step 3. What is not reached by then costs a fault at its first touch, as before.
- One of virtax's own tests, `what_the_host_has_is_put_back_in_sight_and_nothing_else`, compares two times. In our lab, which is one virtual machine deeper, it sometimes fails, with this patch and without it. Directly on the server it passes both ways.

virtax does not take changes from outside, so this is meant as evidence and as a starting point, not as a pull request.
