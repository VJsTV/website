---
layout: vjs-detail
title: "openFrameworks"
name: "openframeworks"
category: "Visual Programming"
developer: "openFrameworks contributors"
website: "https://openframeworks.cc/"
description: "An open-source C++ toolkit for building visual instruments. Capture live camera frames, analyze their pixels and draw graphics that respond to the stage."
logo_abbr: "OF"
featured: false
---

Build a silhouette effect around a fixed stage camera. At soundcheck, save a reference frame of the empty stage. In your C++ application, compare each new frame with that reference and mark the pixels that have changed. Use the resulting silhouette as a mask to fill the performer's outline with a moving pattern.

Give yourself a control for how much a pixel must change to count as foreground. You can adjust it under show lighting to keep small shadows out of the projection. [Work through background subtraction in the openFrameworks book](https://openframeworks.cc/ofBook/chapters/image_processing_computer_vision.html).
