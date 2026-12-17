# Known limitations

| What | Limitation |
| --- | --- |
| `ros2 security` (sros2) | Does not work: `create_keystore` fails with `TypeError: curve must be an EllipticCurve instance`. |
| `ros2 run rmw_zenoh_cpp rmw_zenohd` | Fails to start as is, because the guest has no IPv6. Run it with `ZENOH_CONFIG_OVERRIDE='listen/endpoints=["tcp/0.0.0.0:7447"]'`. |
| `ros2 bag` | Not installed. |
| OpenCV (`?addons=camera`) | Only the libraries v4l2_camera links (core, imgproc, imgcodecs and their dependencies). `cv2` (OpenCV for Python) and so `cv_bridge` in Python are not installed. |
| Camera calibration | v4l2_camera warns that `~/.ros/camera_info/unkernel_host_camera.yaml` is not found, and publishes an empty `camera_info`. |
| Building packages | No C/C++ compiler and no `colcon`. |
| Tools left out of the image | CMake, cppcheck, uncrustify, binutils, Python linters (`ament_flake8` and others), pytest, Tcl/Tk (`tkinter`). See [`scripts/ros-exclude.txt`](../scripts/ros-exclude.txt). |
| Talking to ROS 2 on your PC | Only over rmw_zenoh, through a Wisp server on the PC (`?wisp=`, see [ROS 2 on your PC](../README.md#ros-2-on-your-pc)): DDS discovery is limited to the guest. |
