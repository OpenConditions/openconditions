#include "traffxml/traff_model_xml.hpp"
#include <pugixml.hpp>

#include <cassert>
#include <fstream>
#include <iostream>
#include <iterator>
#include <set>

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

// Compare serialized IDs, before parsing can silently drop an unsupported
// message, with what the pinned reader accepts from the full generic feeds.
void checkInventory(std::string const & dir) {
  std::set<std::string> expected;
  for (auto name : {"natures.xml", "effects.xml"})
    for (auto const & message : read(dir + name))
      expected.insert(message.m_id);
  pugi::xml_document download;
  assert(download.load_file((dir + "comaps-inventory.xml").c_str()));
  TraffFeed parsed;
  assert(ParseTraff(download, std::nullopt, parsed));
  assert(parsed.size() == expected.size());
  for (auto const & node : download.select_nodes("/feed/message"))
    assert(expected.erase(node.node().attribute("id").value()) == 1);
  assert(expected.empty());
}

void checkSubscription(std::string const & dir) {
  auto response = [&](char const * name) {
    std::ifstream input(dir + name + ".xml");
    assert(input);
    return ParseResponse(std::string(std::istreambuf_iterator<char>(input), {}));
  };
  auto const first = response("subscribe");
  assert(first.m_status == ResponseStatus::Ok && !first.m_subscriptionId.empty());
  assert(first.m_timeout == 3600 && first.m_feed && first.m_feed->size() == 1);
  auto const & original = first.m_feed->front();
  assert(original.m_id == "oc:situation:interop:line" && !original.m_cancellation);
  auto const poll = response("unchanged");
  assert(poll.m_status == ResponseStatus::Ok && poll.m_subscriptionId == first.m_subscriptionId);
  assert(poll.m_feed && poll.m_feed->empty());
  auto const change = response("change");
  assert(change.m_status == ResponseStatus::Ok && change.m_subscriptionId == first.m_subscriptionId);
  assert(change.m_feed && change.m_feed->size() == 1);
  assert(change.m_feed->front().m_id == "oc:situation:interop:east");
  auto const withdrawn = response("withdrawn");
  assert(withdrawn.m_status == ResponseStatus::Ok && withdrawn.m_feed && withdrawn.m_feed->size() == 1);
  auto const & cancellation = withdrawn.m_feed->front();
  assert(cancellation.m_id == original.m_id && cancellation.m_cancellation);
  assert(!cancellation.m_location && cancellation.m_events.empty());
  auto const restored = response("restored");
  assert(restored.m_feed && restored.m_feed->size() == 1);
  auto const & back = restored.m_feed->front();
  assert(back.m_id == original.m_id && !back.m_cancellation);
  // TrafficManager accepts a cached ID only with a strictly newer update.
  assert(original.m_updateTime < cancellation.m_updateTime);
  assert(cancellation.m_updateTime < back.m_updateTime);
  auto const download = read(dir + "download.xml");
  assert(download.size() == 1 && download.front().m_id == original.m_id);
  assert(download.front().m_expirationTime.ToString() == "2026-09-06T11:00:00Z");
  assert(download.front().m_events.at(0).m_type == EventType::RestrictionClosed);
  assert(response("expired").m_status == ResponseStatus::SubscriptionUnknown);
}

int main(int argc, char ** argv) {
  assert(argc == 2);
  if (std::string(argv[1]) == "--filter") {
    std::cout << FiltersToXml({{6, 51, 7, 52}});
    return 0;
  }
  std::string const dir = std::string(argv[1]) + "/";
  checkSubscription(dir);
  checkInventory(dir);
  auto const speed = read(dir + "finland.xml");
  // The reader skips the separate intermittent stop. The speed must
  // retain both work-zone endpoints and its original, longer interval.
  assert(speed.size() == 1);
  auto const & message = speed.front();
  assert(message.m_id == "oc:situation:fi-digitraffic-events:whole");
  assert(message.m_expirationTime.ToString() == "2026-09-07T08:00:00Z");
  assert(message.m_startTime.value().ToString() == "2026-09-06T08:00:00Z");
  assert(message.m_endTime.value().ToString() == "2026-09-07T08:00:00Z");
  assert(message.m_events.size() == 1); // CoMaps skips CONSTRUCTION_ROADWORKS.
  auto const & limit = message.m_events.front();
  assert(limit.m_type == EventType::RestrictionSpeedLimit && limit.m_speed == 50);
  auto const & place = message.m_location.value();
  assert(!place.m_fuzziness && place.m_directionality == Directionality::BothDirections);
  auto const & from = place.m_from.value().m_coordinates;
  auto const & to = place.m_to.value().m_coordinates;
  assert(from.m_lat == 60 && from.m_lon == 24);
  assert(to.m_lat == 60 && to.m_lon == 24.009);

  assert(!limit.m_length);
  auto const west = read(dir + "westbound.xml");
  assert(west.size() == 1 && west.front().m_events.size() == 1);
  assert(west.front().m_events.front().m_speed == 50);
  auto const & directed = west.front().m_location.value();
  assert(directed.m_directionality == Directionality::OneDirection);
  assert(directed.m_from.value().m_coordinates.m_lon == 24.009);
  assert(directed.m_to.value().m_coordinates.m_lon == 24);
  // This checks the XML reader only. The routing decoder ignores m_length.
  auto const lengths = read(dir + "finland-lengths.xml");
  assert(lengths.size() == 2);
  auto const wholeFirst = lengths.front().m_id == message.m_id;
  assert((wholeFirst ? lengths.front() : lengths.back()).m_id == message.m_id);
  auto const & partial = wholeFirst ? lengths.back() : lengths.front();
  assert(partial.m_id == "oc:situation:fi-digitraffic-events:short");
  assert(partial.m_events.size() == 1);
  auto const & event = partial.m_events.front();
  assert(event.m_type == EventType::RestrictionSpeedLimit && event.m_speed == 50);
  assert(event.m_length == 100);
  auto const & zone = partial.m_location.value();
  assert(zone.m_from.value().m_coordinates.m_lon == 24);
  assert(zone.m_to.value().m_coordinates.m_lon == 24.009);

  auto const table = read(dir + "table.xml");
  assert(table.size() == 1);
  assert(table.front().m_location.value().m_fuzziness == Fuzziness::LowRes);
  assert(table.front().m_events.at(0).m_type == EventType::RestrictionClosed);
  assert(read(dir + "withheld.xml").empty());
  // One-point messages are valid in libtraff, unsupported by this reader.
  assert(read(dir + "point.xml", false).empty());
  auto const open = read(dir + "open-ended.xml");
  assert(open.size() == 1 && open.front().m_expirationTime.ToString() == "2026-09-06T11:00:00Z");
  assert(read(dir + "construction.xml", false).empty());
  std::cout << "CoMaps read both speeds, preserved westbound order, optional length and LOW_RES, skipped the isolated point.\n";
}
