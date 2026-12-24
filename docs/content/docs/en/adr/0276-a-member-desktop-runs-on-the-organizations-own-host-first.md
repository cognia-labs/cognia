---
title: "0276 — A member desktop runs on the organization's own Host first"
description: "Amends ADR-0272 and ADR-0233. The first provider for member desktops is the organization Host itself: the existing desktop image in a gVisor container, with an encrypted volume per member, no internet unless the organization allows a domain, pause then shut down when idle, and a usage receipt instead of a vendor bill. A self-hosted microVM provider is the stronger tier that follows."
---

# ADR 0276 — A member desktop runs on the organization's own Host first

**Status:** Accepted. Usage receipts, the volume service, the desktop gateway, the Docker proxy's desktop role, the engine that drives them and the organization's ledger are built; no provider joins them yet, so desktops stay off. Plan `docs/plans/2026-12-23-member-desktop-on-host.md`.
**Date:** 2026-12-23
**Amends:** [ADR-0272](./0272-multi-user-host-and-cloud-desktop-isolation) (what settles a desktop, who may provide one), [ADR-0233](./0233-a-managed-desktop-accepts-a-delivered-commit) (E2B stays the provider for personal managed desktops)

## Context

ADR-0272 designed a private desktop per member, and `MemberDesktopPool` names what a provider must do: reserve, provision, freeze, destroy, open a viewer. No provider implements it. E2B's adapter refuses, because its API was not found to give a bill per sandbox, and freeze and a disk per member were never qualified.

An organization Host is one machine running Docker Compose, with gVisor (`runsc`) as its default runtime. Cognia already ships a Linux desktop image and pauses it for personal use. A provider that needs a virtualization cluster asks far more of an operator than the rest of the product does.

A check on 2026-12-23 ran that image under gVisor (release-20261019.0, Docker 29.5.2, arm64 Linux VM, 2 CPUs, 1.2 GB):

| Checked | Result |
| --- | --- |
| Desktop, Chromium, typing, clicks, screenshots | Work. Screenshot median 45 ms, 35 ms under runc |
| Start until ready | 3 to 6 s |
| Pause and resume | 23 ms and 58 ms. A counter in the guest stood still while paused and went on from the same value. Memory stays in use |
| Stop, close the volume, reopen, start | Files are kept, open programs are not |
| LUKS volume per member | Works as the home directory. No plaintext in the closed volume, a wrong key is refused, and erasing the key slots makes it unreadable |
| Network | An `internal` network alone still let the guest open the Host's SSH port. With `gateway_mode_ipv4=isolated` the Host, the LAN, the internet and another member's desktop were all unreachable, and one allowed domain worked through a proxy |

## Decision

1. **The first provider is the Host.** Each desktop is one gVisor container from Cognia's desktop image, pinned by digest, on the organization's own Host. It is a new `MemberDesktopPool` provider. It is not the personal Docker sandbox, which stays limited to the device's owner.
2. **gVisor is the floor, and an organization may ask for more.** Members of one organization share a Host kernel boundary of the same strength as their agent tasks. An administrator may require a microVM. A Host that cannot provide one then offers no desktops, and never falls back.
3. **The stronger tier is a self-hosted microVM behind the E2B protocol.** CubeSandbox and E2B Embed are the candidates. Neither is chosen here; each has to pass the same qualification.
4. **Idle means pause, then shut down.** After 10 minutes without use the desktop is paused. After another 30 minutes, or sooner when the Host is short of memory, it is shut down and only its disk is kept. The person is told beforehand that open programs will close.
5. **Each member has their own encrypted disk.** It is a LUKS volume of fixed size, open only while the desktop exists. The key is sealed under the Host's master key. Deleting the key is how the data is destroyed. A small root service on the Host opens and closes these volumes. It accepts nothing but a member volume's id and runs no other command.
6. **No internet unless the organization allows a domain.** Every desktop has its own isolated network whose only neighbour is the Host's desktop gateway. The gateway admits HTTPS to the organization's allowed domains, records the domain and the decision, and refuses private, loopback, link-local and metadata addresses after resolving the name. An allowed domain is shown as a way for data to leave.
7. **A desktop on the Host settles by usage.** The receipt lists CPU, memory, disk and time, and what became of the container, the network and the disk. It is issued only after the Host has seen that the container is gone and the volume is closed or destroyed, and it releases the quota. It carries no price. A provider that charges money still needs its own final bill, as ADR-0272 says.
8. **The desktops a Host may hold follow from its configured capacity**, checked together with its tasks. The constant of two remains the default. One desktop per member stays.
9. **A person confirms every deletion of a disk.** The member may delete their own at any time while no desktop uses it. When they leave or are paused, the disk is sealed and follows ADR-0272 Q2: nobody can delete it for 30 days, nothing deletes it by itself after that, and an owner or administrator then confirms it. A person who comes back gets a new disk. The collaboration server decides who may delete and records it before the Host destroys anything. The Host marks the disk first, so a deletion that was interrupted is finished and never undone.

## Consequences

- An organization can offer desktops without another machine, account or KVM.
- A paused desktop still holds its memory. Capacity counts it in full until it is shut down.
- A flaw in gVisor exposes the Host and everyone on it. That is the reason for the second tier.
- Chromium runs without its own sandbox inside the container, so the container is the only boundary around a web page.
- Installing a Host for desktops needs root once more, for the volume service.
- Container names do not resolve inside gVisor on these networks, so the gateway is reached by address.
- Disks of people who left take up space until somebody confirms their deletion. The device page counts them.
- The volume keys are sealed under the Host's master key, outside its secret store. After that key is rotated, `cognia-member-volumes rekey` has to seal them again.
- The Host's Docker proxy admits a desktop only when the request equals the one shape built from the operator's settings. Changing the shape means changing that one place.
- The gateway stands on every desktop's network, so it refuses to start while its container forwards packets.
- Not yet known: video-heavy pages, and more than two desktops at once. Docker before 28 has no isolated gateway mode and is not supported. x86-64 and two desktops at once passed the checks on 2026-12-24. Each Host still has to qualify before its switch may be turned on.

## Considered options

- **KubeVirt.** The most complete lifecycle and isolation, and the most to operate. It fits an organization that already runs such a cluster, and can be added behind the same interface.
- **E2B's cloud for members.** Rejected as the first provider: no bill per sandbox was found, and data leaves the organization.
- **A microVM first.** Rejected: it needs a second machine or KVM, and rests on young software.
- **Delete a sealed disk by itself after 30 days, or let an administrator delete it earlier.** Rejected on 2026-12-24: a mistake could not be undone, and ADR-0272 Q2 already asks for a confirmation.
- **Pause only.** Rejected: paused desktops would hold the Host's memory all day.
- **Rely on full-disk encryption of the Host.** Rejected: it cannot destroy one member's data by deleting a key.
