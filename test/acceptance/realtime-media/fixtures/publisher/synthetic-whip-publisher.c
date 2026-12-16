#include <gst/gst.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ENDPOINT_LIMIT 4096
#define TOKEN_LIMIT 16384

static volatile sig_atomic_t stopping = 0;

static void request_stop(int signal_number) {
  (void)signal_number;
  stopping = 1;
}

static void wipe_secret(char *value) {
  if (value == NULL) return;
  volatile unsigned char *cursor = (volatile unsigned char *)value;
  size_t remaining = strlen(value);
  while (remaining-- > 0) *cursor++ = 0;
}

static char *read_bounded_line(size_t limit) {
  char *value = calloc(limit + 2, 1);
  if (value == NULL || fgets(value, (int)limit + 2, stdin) == NULL) {
    free(value);
    return NULL;
  }
  size_t length = strlen(value);
  if (length == 0 || (length > limit && value[length - 1] != '\n')) {
    free(value);
    return NULL;
  }
  while (length > 0 && (value[length - 1] == '\n' || value[length - 1] == '\r')) {
    value[--length] = '\0';
  }
  if (length == 0) {
    free(value);
    return NULL;
  }
  return value;
}

static gboolean endpoint_allowed(const char *endpoint) {
  GUri *uri = g_uri_parse(endpoint, G_URI_FLAGS_NONE, NULL);
  if (uri == NULL) return FALSE;
  const char *scheme = g_uri_get_scheme(uri);
  const char *host = g_uri_get_host(uri);
  gboolean allow_http = g_strcmp0(g_getenv("GAIA_ACCEPTANCE_ALLOW_INSECURE_HTTP"), "true") == 0;
  gboolean allowed = host != NULL && *host != '\0' && g_uri_get_userinfo(uri) == NULL &&
    g_uri_get_fragment(uri) == NULL &&
    (g_strcmp0(scheme, "https") == 0 || (allow_http && g_strcmp0(scheme, "http") == 0));
  g_uri_unref(uri);
  return allowed;
}

int main(int argc, char **argv) {
  char *endpoint = read_bounded_line(ENDPOINT_LIMIT);
  char *token = read_bounded_line(TOKEN_LIMIT);
  if (endpoint == NULL || token == NULL || !endpoint_allowed(endpoint)) {
    free(endpoint);
    wipe_secret(token);
    free(token);
    fputs("invalid publisher grant\n", stderr);
    return 2;
  }

  gst_init(&argc, &argv);
  GError *error = NULL;
  /* Match the Pi publisher's single-slice contract for Egress H.264 depayloading. */
  GstElement *pipeline = gst_parse_launch(
    "videotestsrc is-live=true pattern=smpte ! "
    "video/x-raw,format=I420,width=1280,height=720,framerate=15/1 ! "
    "x264enc speed-preset=ultrafast tune=zerolatency bitrate=2000 key-int-max=30 "
    "sliced-threads=false option-string=slices=1 ! "
    "rtph264pay pt=97 config-interval=-1 ! "
    "application/x-rtp,media=video,encoding-name=H264,payload=97,clock-rate=90000 ! "
    "whipsink name=whip",
    &error);
  if (pipeline == NULL || error != NULL) {
    if (error != NULL) g_error_free(error);
    if (pipeline != NULL) gst_object_unref(pipeline);
    free(endpoint);
    wipe_secret(token);
    free(token);
    fputs("publisher pipeline unavailable\n", stderr);
    return 3;
  }

  GstElement *whip = gst_bin_get_by_name(GST_BIN(pipeline), "whip");
  if (whip == NULL) {
    gst_object_unref(pipeline);
    free(endpoint);
    wipe_secret(token);
    free(token);
    fputs("WHIP sink unavailable\n", stderr);
    return 4;
  }
  g_object_set(whip, "whip-endpoint", endpoint, "auth-token", token, NULL);
  wipe_secret(token);
  free(token);
  free(endpoint);

  signal(SIGINT, request_stop);
  signal(SIGTERM, request_stop);
  GstBus *bus = gst_element_get_bus(pipeline);
  if (gst_element_set_state(pipeline, GST_STATE_PLAYING) == GST_STATE_CHANGE_FAILURE) {
    gst_object_unref(bus);
    gst_object_unref(whip);
    gst_object_unref(pipeline);
    fputs("publisher could not start\n", stderr);
    return 5;
  }

  int exit_code = 0;
  while (!stopping) {
    GstMessage *message = gst_bus_timed_pop_filtered(
      bus,
      GST_SECOND,
      GST_MESSAGE_ERROR | GST_MESSAGE_EOS);
    if (message == NULL) continue;
    exit_code = GST_MESSAGE_TYPE(message) == GST_MESSAGE_ERROR ? 6 : 0;
    gst_message_unref(message);
    break;
  }

  gst_element_set_state(pipeline, GST_STATE_NULL);
  gst_object_unref(bus);
  gst_object_unref(whip);
  gst_object_unref(pipeline);
  return exit_code;
}
