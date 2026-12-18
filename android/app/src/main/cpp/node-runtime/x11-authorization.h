#pragma once
#include <jni.h>
bool initializeX11Authorization(JNIEnv* env);
void releaseX11Authorization(JNIEnv* env);
