# Copyright the OpenConditions authors.
# SPDX-License-Identifier: Apache-2.0

"""OpenLR references for the in-memory and PostGIS road fixtures."""

from __future__ import annotations

import math

from openlr import FOW, FRC, Coordinates, LineLocationReference, LocationReferencePoint
from openlr_dereferencer.maps.wgs84 import bearing as wgs_bearing
from openlr_dereferencer.maps.wgs84 import distance

from tests.conftest import NODE_A, NODE_B, NODE_C


def bearing_deg(a: tuple[float, float], b: tuple[float, float]) -> float:
    return math.degrees(wgs_bearing(Coordinates(*a), Coordinates(*b))) % 360


def lrp(lon: float, lat: float, bear: float, lfrcnp: FRC, dnp: float) -> LocationReferencePoint:
    return LocationReferencePoint(
        lon=lon,
        lat=lat,
        frc=FRC.FRC3,
        fow=FOW.SINGLE_CARRIAGEWAY,
        bear=bear,
        lfrcnp=lfrcnp,
        dnp=round(dnp),
    )


def abc_distance() -> float:
    return distance(Coordinates(*NODE_A), Coordinates(*NODE_B)) + distance(
        Coordinates(*NODE_B), Coordinates(*NODE_C)
    )


def ab_to_c_reference() -> LineLocationReference:
    """A two-LRP reference describing the road from A to C through B."""

    first = lrp(*NODE_A, bearing_deg(NODE_A, NODE_B), FRC.FRC3, abc_distance())
    # The last LRP's bearing points back along the line, per the OpenLR spec.
    last = lrp(*NODE_C, bearing_deg(NODE_C, NODE_B), FRC.FRC7, 0)
    return LineLocationReference(points=[first, last], poffs=0.0, noffs=0.0)


def far_reference() -> LineLocationReference:
    # An LRP pair in open water far from every road in the graph.
    a = (0.0, 0.0)
    b = (0.01, 0.0)
    dnp = distance(Coordinates(*a), Coordinates(*b))
    first = lrp(*a, bearing_deg(a, b), FRC.FRC3, dnp)
    last = lrp(*b, bearing_deg(b, a), FRC.FRC7, 0)
    return LineLocationReference(points=[first, last], poffs=0.0, noffs=0.0)
