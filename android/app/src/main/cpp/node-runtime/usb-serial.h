#pragma once
#include <jni.h>

bool initializeUsbSerial(JNIEnv* env, jobject bridge);
void releaseUsbSerial(JNIEnv* env);
