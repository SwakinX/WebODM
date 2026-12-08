# -*- coding: utf-8 -*-
"""HTTP endpoint for generating a concave boundary from photo GPS positions."""

from rest_framework import status
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from .boundary_core import compute_concave_boundary, DEFAULT_BUFFER_M


class ConcaveHullView(APIView):
    """POST lon/lat points, get back a boundary polygon hugging the outermost ones."""

    permission_classes = (IsAuthenticated,)

    def post(self, request):
        points = request.data.get("points")
        if not isinstance(points, list) or len(points) < 3:
            return Response({"error": "points must be a list of at least 3 [lon, lat] pairs"},
                            status=status.HTTP_400_BAD_REQUEST)

        try:
            buffer_m = float(request.data.get("buffer", DEFAULT_BUFFER_M))
        except (TypeError, ValueError):
            return Response({"error": "buffer must be a number"}, status=status.HTTP_400_BAD_REQUEST)
        if buffer_m < 0 or buffer_m > 100:
            return Response({"error": "buffer must be between 0 and 100 metres"},
                            status=status.HTTP_400_BAD_REQUEST)

        alpha = request.data.get("alpha")
        if alpha is not None:
            try:
                alpha = float(alpha)
            except (TypeError, ValueError):
                return Response({"error": "alpha must be a number"}, status=status.HTTP_400_BAD_REQUEST)
            if alpha <= 0 or alpha > 20:
                return Response({"error": "alpha must be between 0 and 20"}, status=status.HTTP_400_BAD_REQUEST)
        else:
            alpha = None

        try:
            result = compute_concave_boundary(points, buffer_m=buffer_m, alpha_factor=alpha)
        except ValueError as e:
            return Response({"error": str(e)}, status=status.HTTP_400_BAD_REQUEST)

        return Response({
            "type": "FeatureCollection",
            "features": [{
                "type": "Feature",
                "properties": {
                    "name": "camera_concave_boundary",
                    "alpha_m": result["alpha_m"],
                    "buffer_m": result["buffer_m"],
                    "area_ha": result["area_ha"],
                },
                "geometry": {"type": "Polygon", "coordinates": [result["coordinates"]]},
            }],
            "diagnostics": {k: result[k] for k in
                            ("epsg", "alpha_m", "alpha_factor", "spacing_m", "buffer_m",
                             "points_in", "points_used", "rings", "area_ha", "area_before_buffer_ha")},
        })
