#include "traffxml/traff_model_xml.hpp"
#include <pugixml.hpp>

#include <cassert>
#include <iostream>

#ifdef NDEBUG
#error "CoMaps compatibility checks require assertions"
#endif

using namespace traffxml;

TraffFeed read(std::string const & file, bool expected = true) {
  pugi::xml_document document;
  assert(document.load_file(file.c_str()));
  TraffFeed feed;
  // External feeds have no offline map cache to decode.
  assert(ParseTraff(document, std::nullopt, feed) == expected);
  return feed;
}

int main(int argc, char ** argv) {
  assert(argc == 2);
  std::string const dir = std::string(argv[1]) + "/";
  auto const speed = read(dir + "finland.xml");
  assert(speed.size() == 1);
  auto const & message = speed.front();
  assert(message.m_id == "oc:situation:fi-digitraffic-events:whole");
  assert(message.m_expirationTime.ToString() == "2026-09-07T08:00:00Z");
  assert(message.m_startTime.value().ToString() == "2026-09-06T08:00:00Z");
  assert(message.m_events.size() == 1); // CoMaps skips CONSTRUCTION_ROADWORKS.
  auto const & limit = message.m_events.front();
  assert(limit.m_type == EventType::RestrictionSpeedLimit && limit.m_speed == 50);
  auto const & place = message.m_location.value();
  assert(!place.m_fuzziness && place.m_directionality == Directionality::BothDirections);
  auto const & from = place.m_from.value().m_coordinates;
  auto const & to = place.m_to.value().m_coordinates;
  assert(from.m_lat == 60 && from.m_lon == 24);
  assert(to.m_lat == 60 && to.m_lon == 24.009);

  auto const table = read(dir + "table.xml");
  assert(table.size() == 1);
  assert(table.front().m_location.value().m_fuzziness == Fuzziness::LowRes);
  assert(table.front().m_events.at(0).m_type == EventType::RestrictionClosed);
  assert(read(dir + "withheld.xml").empty());
  // One-point messages are valid in libtraff, unsupported by this reader.
  assert(read(dir + "point.xml", false).empty());
  assert(read(dir + "open-ended.xml", false).empty());
  assert(read(dir + "construction.xml", false).empty());
  std::cout << "CoMaps accepted the Finnish speed and LOW_RES closure, skipped the isolated point.\n";
}
