#pragma once
#include "traffic/speed_groups.hpp"
#include <cassert>
#include <cstdlib>
#include <ctime>
#include <iomanip>
#include <map>
#include <sstream>
#include <string>

#define LOG(...) ((void)0)
#define ASSERT(condition, ...) assert(condition)
#define UNREACHABLE() std::abort()

namespace ms {
struct LatLon {
  double m_lat = 0, m_lon = 0;
  static LatLon Zero() { return {}; }
};
}

// Offline map coloring and request filters are outside the external-feed path.
// Fail immediately if this test ever starts depending on them.
namespace platform { using CountryFile = std::string; }
struct MwmSet {
  struct MwmId {
    bool operator<(MwmId const &) const { std::abort(); }
    bool IsAlive() const { std::abort(); }
    MwmId const * GetInfo() const { std::abort(); }
    int64_t GetVersion() const { std::abort(); }
    char const * GetCountryName() const { std::abort(); }
  };
};
struct DataSource {
  MwmSet::MwmId GetMwmIdByCountryFile(platform::CountryFile const &) const { std::abort(); }
};
namespace traffic {
struct Condition {};
struct TrafficInfo {
  struct GlobalColoring {};
  struct RoadSegmentId {
    RoadSegmentId(uint32_t, uint32_t, uint32_t) { std::abort(); }
    bool operator<(RoadSegmentId const &) const { std::abort(); }
    uint32_t GetFid() const { std::abort(); }
    uint32_t GetIdx() const { std::abort(); }
    uint32_t GetDir() const { std::abort(); }
  };
  using SimpleColoring = std::map<RoadSegmentId, SpeedGroup>;
};
}
namespace m2 {
struct RectD {
  double west, south, east, north;
  double minX() const { return west; }
  double minY() const { return south; }
  double maxX() const { return east; }
  double maxY() const { return north; }
};
}
namespace mercator {
// Fixture rectangles are already in degrees. Exercise the real filter serializer.
inline double XToLon(double lon) { return lon; }
inline double YToLat(double lat) { return lat; }
}
