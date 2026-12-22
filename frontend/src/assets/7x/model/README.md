# 3D view of the 7X

- `7x.bin`: a model of the car, measured from the five Australian photos in `../views/`. It is not a Zeekr file.
- `*-top.webp`: the roof and bonnet from above, drawn in each paint colour. No photo shows them.

`src/lib/car3d.ts` projects the photos onto the model. At the five photographed angles the photo itself is shown.
The right side is the left side's photos mirrored, without the charge port and with the lettering the right way round.
The roof and everything seen from above are an approximation.

`7x.bin` layout, little endian: `uint32` point count, `uint32` triangle count, then four `int16` per point
(forward, left, up as metres / 3 x 32767, and the part number), then three `uint16` per triangle.
