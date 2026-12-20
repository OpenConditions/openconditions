# Traffic levels expire per sensor

At startup, ingest applies `0003_flow_confirmation.sql`. It adds the nullable timestamp `los_confirmed_at` to `conditions.observation_latest`. This changes only the table metadata and leaves existing rows untouched.

A declared traffic level expires 15 minutes after the sensor last confirmed it. Until a payload confirms an existing reading, its age counts from the reading time. An unchanged response renews only the sensors in the last publication.

Barcelona TRAMS status 0 now publishes `traffic.los` as `unknown`. The next fusion pass clears that sensor’s previous congestion.
