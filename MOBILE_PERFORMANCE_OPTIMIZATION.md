# Mobile Performance Optimization

## Scope

This patch focuses on reducing unnecessary client-side camera/AI work in the Player App while preserving the existing UI and gameplay rules.

## Changes

1. `resources/views/player-app/pose-heal/poseHeal.js`
   - MediaPipe pose inference is throttled to a maximum target of 15 inferences per second.
   - Camera-frame drawing and pose-overlay rendering continue on newly available video frames, reusing the most recent landmarks between inference runs.
   - Cached inference state is reset when opening Pose Heal or switching cameras.

2. `resources/views/player-app/app.js`
   - Face tracking interval changed from 150 ms to 300 ms.
   - Added an in-flight guard so a slow face inference cannot overlap with another inference.
   - QR scanner minimum FPS changed from 15 to 10, matching the existing 10 FPS configuration used by the Player App scanners.

## Deliberately unchanged

- Gun Detection polling interval and gameplay shooting rules.
- Pose Heal success thresholds, movement classification rules, HP rewards, and session timing.
- Face authentication workflow and server API payloads.
- QR payload processing, QR lock duration, and gameplay effects.
- UI markup, styles, and navigation.

## Validation

- JavaScript syntax checked with `node --check` for both modified files.
- Device-level thermal, battery, FPS, and camera compatibility tests still need to be performed on representative Android/iOS devices. No thermal improvement percentage is claimed without those measurements.
