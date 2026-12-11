#!/bin/sh
set -eu
systemctl start docker
docker start kick-native-virtual >/dev/null
# Keep the distro alive after Docker detaches from the container.
exec docker events --filter type=container --filter container=kick-native-virtual
