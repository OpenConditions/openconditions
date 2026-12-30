import java.io.FileInputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.HashSet;
import java.util.List;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;
import org.traffxml.traff.TraffEvent;
import org.traffxml.traff.TraffFeed;
import org.traffxml.traff.TraffLocation;
import org.traffxml.traff.TraffMessage;
import org.traffxml.traff.TraffSupplementaryInfo;
import org.traffxml.traff.subscription.FilterItem;
import org.traffxml.traff.subscription.TraffRequest;
import org.traffxml.traff.subscription.TraffResponse;

/** Independent consumer assertions; uses upstream deserialization, never OC's XML parser. */
public class CheckTraff {
    private static TraffResponse response(String dir, String name) throws Exception {
        return TraffResponse.read(Files.readString(Path.of(dir, name + ".xml")));
    }

    private static void checkSubscription(String dir) throws Exception {
        TraffResponse capabilities = response(dir, "capabilities");
        if (capabilities.capabilities.minVersion != 8 || capabilities.capabilities.targetVersion != 8)
            throw new AssertionError("TraFF version");
        TraffResponse first = response(dir, "subscribe");
        if (first.status != TraffResponse.Status.OK || first.subscriptionId.isEmpty() || first.timeout != 3600)
            throw new AssertionError("subscription");
        if (first.feed.getMessages().size() != 1) throw new AssertionError("initial feed");
        TraffMessage original = first.feed.getMessages().get(0);
        if (!original.id.equals("oc:situation:interop:line") || original.isCancellation)
            throw new AssertionError("initial message");
        TraffResponse poll = response(dir, "unchanged");
        if (!first.subscriptionId.equals(poll.subscriptionId) || !poll.feed.getMessages().isEmpty())
            throw new AssertionError("empty poll");
        TraffResponse change = response(dir, "change");
        if (!first.subscriptionId.equals(change.subscriptionId) || change.feed.getMessages().size() != 1
                || !change.feed.getMessages().get(0).id.equals("oc:situation:interop:east"))
            throw new AssertionError("changed filter");
        TraffResponse withdrawn = response(dir, "withdrawn");
        if (withdrawn.feed.getMessages().size() != 1) throw new AssertionError("withdrawal count");
        TraffMessage cancellation = withdrawn.feed.getMessages().get(0);
        if (!cancellation.isCancellation || !original.id.equals(cancellation.id) || cancellation.location != null)
            throw new AssertionError("cancellation");
        TraffMessage restored = response(dir, "restored").feed.getMessages().get(0);
        if (!original.id.equals(restored.id) || restored.isCancellation
                || !original.updateTime.before(cancellation.updateTime)
                || !cancellation.updateTime.before(restored.updateTime)
                || !original.receiveTime.equals(restored.receiveTime))
            throw new AssertionError("restore ordering");
        try (FileInputStream input = new FileInputStream(Path.of(dir, "download.xml").toFile())) {
            TraffFeed download = TraffFeed.read(input);
            if (download.getMessages().size() != 1 || !download.getMessages().get(0).id.equals(original.id)
                    || !download.getMessages().get(0).expirationTime.toInstant().equals(Instant.parse("2026-09-06T11:00:00Z")))
                throw new AssertionError("download");
        }
        if (response(dir, "expired").status != TraffResponse.Status.SUBSCRIPTION_UNKNOWN)
            throw new AssertionError("expired subscription");
    }

    public static void main(String[] args) throws Exception {
        if (args.length == 2 && args[1].equals("--requests")) {
            java.util.Locale.setDefault(java.util.Locale.ROOT);
            var change = new TraffRequest(TraffRequest.Operation.SUBSCRIPTION_CHANGE, "SESSION",
                    List.of(new FilterItem("51 6 52 7", null), new FilterItem("51 7 52 8", null)));
            var poll = new TraffRequest(TraffRequest.Operation.POLL, "SESSION", null);
            Files.writeString(Path.of(args[0], "java-change.xml"), change.toXml());
            Files.writeString(Path.of(args[0], "java-poll.xml"), poll.toXml());
            return;
        }
        checkSubscription(args[0]);
        String[] names = {"line", "point", "empty", "withheld", "bulk", "finland", "table"};
        int[] counts = {1, 1, 0, 0, 5001, 2, 1};
        for (int i = 0; i < names.length; i++) {
            try (FileInputStream input = new FileInputStream(Path.of(args[0], names[i] + ".xml").toFile())) {
                TraffFeed feed = TraffFeed.read(input);
                if (feed.getMessages().size() != counts[i]) throw new AssertionError(names[i] + " count");
                HashSet<String> ids = new HashSet<>();
                for (TraffMessage message : feed.getMessages()) {
                    if (!ids.add(message.id)) throw new AssertionError("duplicate ID");
                    if (message.location.directionality != TraffLocation.Directionality.BOTH_DIRECTIONS)
                        throw new AssertionError("bidirectionality lost");
                    if (message.location.direction != null) throw new AssertionError("direction on bidirectional message");
                    if (!message.receiveTime.toInstant().equals(Instant.parse("2026-09-06T09:30:00Z")))
                        throw new AssertionError("receive time changed");
                    if (!message.updateTime.toInstant().equals(Instant.parse("2026-09-06T09:00:00Z")))
                        throw new AssertionError("update time changed");
                    if (names[i].equals("finland") && message.id.endsWith("#whole/lane_restriction")) {
                        if (message.events.length != 1
                                || message.events[0].type != TraffEvent.Type.RESTRICTION_INTERMITTENT_CLOSURES
                                || !message.startTime.toInstant().equals(Instant.parse("2026-09-06T11:00:00Z"))
                                || !message.endTime.toInstant().equals(Instant.parse("2026-09-06T12:00:00Z")))
                            throw new AssertionError("intermittent stops changed");
                        continue;
                    }
                    if (message.events.length != 2) throw new AssertionError("events lost");
                    if (names[i].equals("table") && message.location.fuzziness != TraffLocation.Fuzziness.LOW_RES)
                        throw new AssertionError("table precision lost");
                    if (names[i].equals("finland") && (!message.id.endsWith(":whole")
                            || message.location.from == null || message.location.to == null
                            || message.events[1].type != TraffEvent.Type.RESTRICTION_SPEED_LIMIT
                            || message.events[1].speed != 50 || message.events[1].length != null))
                        throw new AssertionError("Finnish speed limit changed");
                }
                if (names[i].equals("line") && feed.getMessages().get(0).location.from == null)
                    throw new AssertionError("line endpoints lost");
                if (names[i].equals("point") && feed.getMessages().get(0).location.at == null)
                    throw new AssertionError("point lost");
                System.out.println(names[i] + ": " + counts[i] + " messages accepted");
            }
        }
        try (FileInputStream input = new FileInputStream(Path.of(args[0], "finland-lengths.xml").toFile())) {
            var messages = TraffFeed.read(input).getMessages();
            if (messages.size() != 3 || messages.stream().noneMatch(m -> m.id.endsWith(":whole"))
                    || messages.stream().noneMatch(m -> m.id.endsWith("#whole/lane_restriction")))
                throw new AssertionError("unexpected length-aware feed");
            TraffMessage work = messages.stream().filter(m -> m.id.endsWith(":short")).findFirst().orElseThrow();
            if (work.location.from == null || work.location.to == null
                    || work.events.length != 5
                    || work.events[1].type != TraffEvent.Type.RESTRICTION_NARROW_LANES
                    || work.events[2].type != TraffEvent.Type.RESTRICTION_SINGLE_ALTERNATE_LINE_TRAFFIC
                    || work.events[3].type != TraffEvent.Type.CONSTRUCTION_TEMP_TRAFFIC_LIGHT
                    || work.events[4].type != TraffEvent.Type.RESTRICTION_SPEED_LIMIT
                    || work.events[4].speed != 50 || work.events[4].length != 100)
                throw new AssertionError("partial speed or companion controls changed");
        }
        try (FileInputStream input = new FileInputStream(Path.of(args[0], "westbound.xml").toFile())) {
            List<TraffMessage> messages = TraffFeed.read(input).getMessages();
            if (messages.size() != 1) throw new AssertionError("missing westbound limit");
            TraffMessage work = messages.get(0);
            if (work.location.directionality != TraffLocation.Directionality.ONE_DIRECTION
                    || work.location.direction != null || work.location.from.coordinates.lon != 24.009f
                    || work.location.to.coordinates.lon != 24f || work.events.length != 2
                    || work.events[1].type != TraffEvent.Type.RESTRICTION_SPEED_LIMIT || work.events[1].speed != 50)
                throw new AssertionError("westbound speed or direction changed");
        }
        try (FileInputStream input = new FileInputStream(Path.of(args[0], "timing.xml").toFile())) {
            TraffFeed feed = TraffFeed.read(input);
            if (feed.getMessages().size() != 1) throw new AssertionError("broad nature closure recreated");
            TraffMessage message = feed.getMessages().get(0);
            if (!message.id.endsWith("#closure") || message.events.length != 1
                    || !message.startTime.toInstant().equals(Instant.parse("2026-09-07T10:00:00Z"))
                    || !message.endTime.toInstant().equals(Instant.parse("2026-09-07T11:00:00Z")))
                throw new AssertionError("effect interval widened");
        }
        System.out.println("timing: future effect interval preserved without broad nature closure");
        Path delays = Path.of(args[0], "delays.xml");
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
        factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
        NodeList events = factory.newDocumentBuilder().parse(delays.toFile()).getElementsByTagName("event");
        if (events.getLength() != 3) throw new AssertionError("distinct delays lost");
        Element shortDelay = (Element) events.item(1);
        Element longDelay = (Element) events.item(2);
        if (!shortDelay.getAttribute("q_duration").equals("0:10")
                || !shortDelay.getAttribute("length").equals("2400")
                || !longDelay.getAttribute("q_duration").equals("1:30")
                || longDelay.hasAttribute("length"))
            throw new AssertionError("delay duration/queue wire values changed");
        try (FileInputStream input = new FileInputStream(delays.toFile())) {
            TraffFeed feed = TraffFeed.read(input);
            if (feed.getMessages().size() != 1) throw new AssertionError("delay message lost");
            TraffMessage message = feed.getMessages().get(0);
            if (message.events.length != 3 || message.events[1].length != 2400)
                throw new AssertionError("reader lost delay events or queue length");
            // The pinned reader's constructor has TODO qDuration. It accepts the
            // attribute but drops it: DOM assertions above verify the wire value.
            if (message.events[1].getDurationQuantifier() != null
                    || message.events[2].getDurationQuantifier() != null)
                throw new AssertionError("reader duration support changed; update the compatibility contract");
        }
        System.out.println("delays: wire values verified; pinned reader accepts but discards q_duration");
        checkNatures(Path.of(args[0]));
        checkEffects(Path.of(args[0]));
    }

    /** Every crosswalk nature reads back as its own type, in the class the reader assigns it. */
    static void checkNatures(Path dir) throws Exception {
        List<String> expected = Files.readAllLines(dir.resolve("natures.txt"));
        try (FileInputStream input = new FileInputStream(dir.resolve("natures.xml").toFile())) {
            List<TraffMessage> messages = TraffFeed.read(input).getMessages();
            if (messages.size() != expected.size()) throw new AssertionError("nature messages lost");
            for (int i = 0; i < messages.size(); i++) {
                TraffEvent event = messages.get(i).events[0];
                if (event.type == null || !event.type.name().equals(expected.get(i)))
                    throw new AssertionError("nature " + expected.get(i) + " read as " + event.type);
                if (event.eventClass == null || !event.type.name().startsWith(event.eventClass.name() + "_"))
                    throw new AssertionError(expected.get(i) + " has class " + event.eventClass);
            }
        }
        System.out.println("natures: " + expected.size() + " crosswalk event types accepted with their classes");
    }

    /** Each effect's event, its quantifier and the diversion note, plus the message attributes. */
    static void checkEffects(Path dir) throws Exception {
        String[] expected = {
            "RESTRICTION_CLOSED", "RESTRICTION_CARRIAGEWAY_CLOSED", "RESTRICTION_RAMP_CLOSED",
            "RESTRICTION_CLOSED", "RESTRICTION_CLOSED", "RESTRICTION_CLOSED",
            "RESTRICTION_LANE_CLOSED", "RESTRICTION_RESTRICTIONS", "RESTRICTION_CONTRAFLOW",
            "RESTRICTION_SPEED_LIMIT", "DELAY_UNCERTAIN_DURATION", "DELAY_LONG_DELAY",
            "DELAY_VERY_LONG_DELAY", "RESTRICTION_CLOSED",
        };
        try (FileInputStream input = new FileInputStream(dir.resolve("effects.xml").toFile())) {
            List<TraffMessage> messages = TraffFeed.read(input).getMessages();
            if (messages.size() != expected.length) throw new AssertionError("effect messages lost");
            for (int i = 0; i < expected.length; i++) {
                TraffMessage message = messages.get(i);
                if (message.events.length != 2
                        || message.events[0].type != TraffEvent.Type.INCIDENT_ACCIDENT
                        || message.events[0].eventClass != TraffEvent.Class.INCIDENT
                        || !message.events[1].type.name().equals(expected[i])
                        || !expected[i].startsWith(message.events[1].eventClass.name() + "_"))
                    throw new AssertionError(message.id + " events changed");
                if (!message.isForecast) throw new AssertionError(message.id + " forecast lost");
                if (message.urgency != TraffMessage.Urgency.X_URGENT)
                    throw new AssertionError(message.id + " urgency changed");
                TraffLocation location = message.location;
                if (!"Düsseldorf <Süd> & \"Nord\" � ✓".equals(location.roadName)
                        || !"A 46".equals(location.roadRef)
                        || location.roadClass != TraffLocation.RoadClass.MOTORWAY
                        || !"AK Düsseldorf-Süd".equals(location.from.junctionName)
                        || !"AS Erkrath".equals(location.to.junctionName))
                    throw new AssertionError(message.id + " road attributes changed");
            }
            if (messages.get(9).events[1].speed != 60) throw new AssertionError("speed limit changed");
            TraffSupplementaryInfo[] notes = messages.get(13).events[0].supplementaryInfos;
            if (notes.length != 1 || notes[0].siClass != TraffSupplementaryInfo.Class.DIVERSION
                    || notes[0].type != TraffSupplementaryInfo.Type.S_DIVERSION_FOLLOW_DIVERSION_SIGNS)
                throw new AssertionError("diversion lost");
        }
        System.out.println("effects: " + expected.length + " effect events, quantifiers and road attributes accepted");
    }
}
